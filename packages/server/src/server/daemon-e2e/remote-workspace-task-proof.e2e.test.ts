import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { join } from "node:path";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { expect, test, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { IssuedDelegatedGrant } from "../agent/delegated-operation-grants.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { ConnectedHosts } from "../connected-hosts/index.js";
import { createToolHosts } from "../agent/host-operations/index.js";

const { exchange } = vi.hoisted(() => ({ exchange: vi.fn() }));
vi.mock("../owner-chat-delegation/native-ssh.js", () => ({ exchangeOwnerDelegation: exchange }));

test(
  "a protected linked task is queued then recorded only after actual provider turn acceptance",
  { timeout: 60_000 },
  async () => {
    const starts: string[] = [];
    let releaseExisting!: () => void;
    const busy = new Promise<void>((resolve) => {
      releaseExisting = resolve;
    });
    let releaseAssigned!: () => void;
    const assigned = new Promise<void>((resolve) => {
      releaseAssigned = resolve;
    });
    let releaseManager!: () => void;
    const managerBusy = new Promise<void>((resolve) => {
      releaseManager = resolve;
    });
    const agentClients = createTestAgentClients({
      onStartTurn: (prompt) => starts.push(String(prompt)),
      beforeTurnComplete: (prompt) => {
        const text = String(prompt);
        if (text.includes("hold-existing")) return busy;
        if (text.includes("hold-book-manager")) return managerBusy;
        if (/hold-assignment|hold-worker/u.test(text)) return assigned;
        return Promise.resolve();
      },
    });
    const book = await createTestPaseoDaemon({ agentClients });
    const mini = await createTestPaseoDaemon({ agentClients });
    const direct = (daemon: TestPaseoDaemon) =>
      new DaemonClient({
        url: `ws://127.0.0.1:${daemon.port}/ws`,
        clientId: randomUUID(),
        socketPath: daemon.ownerEndpoint,
      });
    const mcp = new Client({ name: "isolated-book-manager", version: "1" });
    const miniMcp = new Client({ name: "isolated-mini-project-lead", version: "1" });
    const unrelatedMcp = new Client({ name: "isolated-other-mini-lead", version: "1" });
    const a = direct(book);
    const b = direct(mini);
    const destination = mini.daemon.getServerId();
    const origin = book.daemon.getServerId();
    const connection = `127.0.0.1:${mini.port}`;
    const directory = await createTempDir("paseo-task-proof-route-");
    const transport = new ConnectedHosts({
      home: directory,
      self: {
        serverId: origin,
        label: "Book",
        version: "0.21.1",
      },
    });
    try {
      await Promise.all([a.connect(), b.connect()]);
      const registeredMini = await a.addHost({
        connection,
        expectedServerId: destination,
        label: "Mac mini",
      });
      await transport.add(
        { connection, expectedServerId: destination },
        { sourceId: "owner", manageSources: true },
      );
      const hosts = createToolHosts(transport);
      await expect
        .poll(
          async () => [
            (await a.listHosts()).hosts[0]?.status,
            (await hosts.directory()).hosts[0]?.status,
          ],
          { timeout: 15000 },
        )
        .toEqual(["online", "online"]);
      const bookDir = join(book.workDir, "manager");
      const miniDir = join(mini.workDir, "target");
      await Promise.all([mkdir(bookDir), mkdir(miniDir)]);
      const register = async (client: typeof a, path: string) =>
        (await client.createWorkspace({ source: { kind: "directory", path } })).workspace!.id;
      const [managerRoom, leadRoom] = await Promise.all([
        register(a, bookDir),
        register(b, miniDir),
      ]);
      const manager = await a.createAgent({
        cwd: bookDir,
        workspaceId: managerRoom,
        provider: "codex",
        labels: { "paseo.role": "assistant" },
      });
      const lead = await b.createAgent({
        cwd: miniDir,
        workspaceId: leadRoom,
        provider: "claude",
        modeId: "auto",
        labels: { "paseo.role": "assistant" },
      });
      const workspaceId = (await b.fetchAgent(lead.id))!.agent.workspaceId!;
      const projectId = (await b.findWorkspace(workspaceId))!.projectId;
      const unrelated = await b.createAgent({
        cwd: miniDir,
        workspaceId,
        provider: "claude",
        labels: { "paseo.role": "assistant" },
      });
      const signFor = (daemon: TestPaseoDaemon) => (id: string) => {
        const agentManager = daemon.daemon.agentManager;
        const tokens = Reflect.get(agentManager, "mcpTokenRegistry") as {
          issue(id: string): string;
        };
        return agentManager.getAgentMcpToken(id) ?? tokens.issue(id);
      };
      const signMini = signFor(mini);
      const openMiniMcp = (client: Client, id: string) =>
        client.connect(
          new StreamableHTTPClientTransport(
            new URL(`http://127.0.0.1:${mini.port}/_internal/mcp/agents`),
            { requestInit: { headers: { Authorization: "Bearer " + signMini(id) } } },
          ),
        );
      await Promise.all([openMiniMcp(miniMcp, lead.id), openMiniMcp(unrelatedMcp, unrelated.id)]);
      const scopedWorker = (client: Client, assignmentId: string) =>
        client.callTool({
          name: "create_agent",
          arguments: {
            provider: "claude/haiku",
            title: "Scoped worker",
            initialPrompt: "edit the disposable fixture.txt",
            settings: { modeId: "default" },
            managementAssignmentId: assignmentId,
          },
        });

      await a.updateAgent(manager.id, {
        projectLeadLink: { projectLeadId: lead.id, serverId: destination, linked: true },
      });
      const readScope = {
        subject: { originServerId: origin, originAgentId: manager.id },
        target: { destinationServerId: destination, workspaceId, projectId },
        action: "workspace.files.read" as const,
      };
      const sign = signFor(book);
      await mcp.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${book.port}/_internal/mcp/agents`),
          { requestInit: { headers: { Authorization: "Bearer " + sign(manager.id) } } },
        ),
      );
      const tracked = { assignmentId: randomUUID(), prompt: "hold-assignment" };
      const sendTracked = (task = tracked) =>
        mcp.callTool({
          name: "send_agent_prompt",
          arguments: {
            agentId: lead.id,
            serverId: destination,
            trackManagementAssignment: true,
            remoteAssignmentRequestId: task.assignmentId,
            prompt: task.prompt,
          },
        });
      const linkedBindingId = async () => {
        const result = await readFile(
          join(mini.paseoHome, "project-lead-reports.json"),
          "utf8",
        ).catch(() => '{"bindings":[]}');
        return (
          JSON.parse(result) as {
            bindings: Array<{ bindingId: string; coordinatorId: string; subordinateId: string }>;
          }
        ).bindings.find(
          (binding) => binding.coordinatorId === manager.id && binding.subordinateId === lead.id,
        )?.bindingId;
      };
      await expect.poll(linkedBindingId, { timeout: 15000 }).toBeTruthy();
      const bindingId = (await linkedBindingId())!;
      // No owner intent or grant exists. The RPC must still reach the recipient once.
      await b.sendAgentMessage(lead.id, "hold-existing");
      await expect
        .poll(() => starts.some((text) => text.includes("hold-existing")), { timeout: 15000 })
        .toBe(true);
      const fromMcp = await sendTracked();
      expect(fromMcp.isError, JSON.stringify(fromMcp.content)).not.toBe(true);
      expect(fromMcp.structuredContent).toMatchObject({
        messageId: tracked.assignmentId,
        deliveryStatus: "queued",
      });
      expect(exchange).not.toHaveBeenCalled();
      expect((await sendTracked()).structuredContent).toMatchObject({
        messageId: tracked.assignmentId,
      });
      let observingGrant: IssuedDelegatedGrant | undefined;
      exchange.mockImplementation(async (_hosts, actual, op, authorize) => {
        expect(actual).toBe(destination);
        expect(authorize()).toBe(true);
        if (op.kind === "issue-workspace-task") expect(op.taskObservation).toBe(true);
        const response = await b.manageDelegatedOperation(op);
        if (!response.result) throw Error(response.error ?? "No test grant");
        if ("grants" in response.result)
          observingGrant = response.result.grants.find(
            ({ grant }) => grant.scope.action === "workspace.task.observe",
          );
        return response.result;
      });
      const ownerIntent = `이 리드에게 "Mac mini"의 "${projectId}" 프로젝트 안의 "${workspaceId}" 파일 작업을 맡겨줘.`;
      await a.sendAgentMessage(manager.id, ownerIntent, { messageId: randomUUID() });
      if (!observingGrant) throw Error("The owner chat did not issue exact observation authority");
      const { grant, credential } = observingGrant as IssuedDelegatedGrant;
      // Keep exercising legacy proofs independently. Reconnect cannot use this credential.
      expect(
        (await a.manageDelegatedOperation({ kind: "forget", grantId: grant.grantId })).result,
      ).toMatchObject({ removed: true });
      const request = { scope: grant.scope, credential, bindingId, leadAgentId: lead.id };
      const prove = (input = request) =>
        hosts.useConfidential!(
          destination,
          (client) => client.proveRemoteWorkspaceTask(input),
          undefined,
          ["workspace.read"],
        );
      const managedRequest = { ...request, credential: { kind: "managedSession" as const } };
      await expect(b.proveRemoteWorkspaceTask(managedRequest)).rejects.toMatchObject({
        code: "permission_denied",
      });
      await expect(
        hosts.useConfidential!(
          destination,
          (client) =>
            client.proveRemoteWorkspaceTask({ ...managedRequest, bindingId: randomUUID() }),
          undefined,
          ["workspace.read", "workspace.write"],
        ),
      ).rejects.toMatchObject({ code: "permission_denied" });
      await expect(b.proveRemoteWorkspaceTask(request)).rejects.toMatchObject({
        code: "permission_denied",
      });
      await expect(prove({ ...request, bindingId: randomUUID() })).rejects.toMatchObject({
        code: "permission_denied",
      });
      await expect(prove({ ...request, scope: readScope })).rejects.toMatchObject({
        code: "permission_denied",
      });
      await expect(prove()).resolves.toMatchObject({ verified: true });
      const dispatch = (extra: { assignmentId: string; prompt: string }) =>
        hosts.useConfidential!(
          destination,
          (client) => client.dispatchRemoteWorkspaceTask({ ...request, ...extra }),
          undefined,
          ["workspace.write"],
        );
      const readReceipt = (id: string) =>
        readFile(join(mini.paseoHome, "remote-assignment-receipts", `${id}.json`), "utf8")
          .then((json) => JSON.parse(json) as { state: string; turnId?: string; proof: unknown })
          .catch(() => null);
      const originRecord = await readFile(
        join(book.paseoHome, "origin-remote-assignment-receipts", `${tracked.assignmentId}.json`),
        "utf8",
      );
      expect(JSON.parse(originRecord)).toMatchObject({
        proof: { managerAgentId: manager.id, leadAgentId: lead.id, projectId },
      });
      expect(originRecord).not.toContain(credential);
      await expect(dispatch(tracked)).resolves.toMatchObject({ state: "queued" });
      await expect(dispatch({ ...tracked, prompt: "Different task" })).rejects.toMatchObject({
        code: "permission_denied",
      });
      expect(starts.some((text) => text.includes(tracked.prompt))).toBe(false);
      expect(await readReceipt(tracked.assignmentId)).toMatchObject({ state: "queued" });
      expect((await scopedWorker(miniMcp, tracked.assignmentId)).isError).toBe(true);
      expect((await scopedWorker(unrelatedMcp, tracked.assignmentId)).isError).toBe(true);
      releaseExisting();
      await expect
        .poll(() => readReceipt(tracked.assignmentId), { timeout: 15000 })
        .toMatchObject({
          state: "accepted",
          turnId: expect.any(String),
          proof: {
            managerAgentId: manager.id,
            leadAgentId: lead.id,
            leadWorkspaceId: workspaceId,
            projectId,
          },
        });
      expect(starts.filter((text) => text.includes(tracked.prompt))).toHaveLength(1);
      expect(JSON.stringify(await readReceipt(tracked.assignmentId))).not.toContain(credential);
      expect(JSON.stringify(await readReceipt(tracked.assignmentId))).not.toContain(tracked.prompt);
      await expect(dispatch(tracked)).resolves.toMatchObject({ state: "accepted" });
      expect((await scopedWorker(unrelatedMcp, tracked.assignmentId)).isError).toBe(true);
      await a.sendAgentMessage(manager.id, "hold-book-manager");
      await expect
        .poll(() => starts.some((text) => text.includes("hold-book-manager")), { timeout: 15000 })
        .toBe(true);
      const worker = await scopedWorker(miniMcp, tracked.assignmentId);
      expect(worker.isError, JSON.stringify(worker.content)).not.toBe(true);
      const childAgentId = (worker.structuredContent as { agentId: string }).agentId;
      await expect
        .poll(
          async () => {
            const records = JSON.parse(
              await readFile(join(mini.paseoHome, "finish-subscriptions.json"), "utf8"),
            ) as Array<{
              childAgentId: string;
              remoteManagementAssignment?: unknown;
            }>;
            return records.find((record) => record.childAgentId === childAgentId)
              ?.remoteManagementAssignment;
          },
          { timeout: 15_000 },
        )
        .toMatchObject({
          assignmentId: tracked.assignmentId,
          bindingId,
          managerServerId: origin,
          managerAgentId: manager.id,
          leadServerId: destination,
          leadAgentId: lead.id,
          leadWorkspaceId: workspaceId,
          projectId,
        });
      const pending = async () =>
        (await b.fetchAgent(childAgentId))?.agent.pendingPermissions ?? [];
      await expect.poll(async () => (await pending()).length, { timeout: 15_000 }).toBe(1);
      const requestId = (await pending())[0]!.id;
      await expect
        .poll(
          async () => {
            const journal = await readFile(
              join(
                mini.paseoHome,
                "remote-workspace-task-outcomes",
                `${tracked.assignmentId}.json`,
              ),
              "utf8",
            ).catch(() => "[]");
            return JSON.parse(journal) as Array<{ requestId?: string; event: string }>;
          },
          { timeout: 8_000 },
        )
        .toMatchObject([{ requestId, event: "permission-required" }]);
      const bookInbox = async () =>
        (
          await mcp.callTool({
            name: "list_management_outcomes",
            arguments: {},
          })
        ).structuredContent as {
          outcomes: Array<{
            id: string;
            childAgentId: string;
            childServerId: string;
            requestId?: string;
            event: string;
            requestVerifiedLive?: boolean;
          }>;
        };
      await expect
        .poll(async () => (await bookInbox()).outcomes, { timeout: 15_000 })
        .toMatchObject([
          {
            childAgentId,
            childServerId: destination,
            requestId,
            event: "permission-required",
            requestVerifiedLive: true,
          },
        ]);
      expect(starts.some((text) => text.includes("Outcome ID:"))).toBe(false);
      const pendingOutcome = (await bookInbox()).outcomes[0]!;
      // Cut only the Book's registered route. The isolated Mini remains reachable
      // from its own owner and persists the result while Book is disconnected.
      await a.updateHost(registeredMini.registrationId, { enabled: false });
      await expect
        .poll(async () => (await bookInbox()).outcomes, { timeout: 10_000 })
        .toMatchObject([{ id: pendingOutcome.id, requestId, requestVerifiedLive: false }]);
      expect(
        (await unrelatedMcp.callTool({ name: "list_management_outcomes", arguments: {} }))
          .structuredContent,
      ).toEqual({ outcomes: [] });
      expect(
        (
          await mcp.callTool({
            name: "acknowledge_management_outcome",
            arguments: {
              outcomeId: pendingOutcome.id,
            },
          })
        ).structuredContent,
      ).toEqual({ handled: true });
      expect((await pending()).map((entry) => entry.id)).toEqual([requestId]);
      expect((await bookInbox()).outcomes).toEqual([]);
      await b.respondToPermissionAndWait(childAgentId, requestId, { behavior: "deny" });
      await expect.poll(async () => (await pending()).length, { timeout: 15_000 }).toBe(0);
      await expect
        .poll(
          async () => {
            const journal = await readFile(
              join(
                mini.paseoHome,
                "remote-workspace-task-outcomes",
                `${tracked.assignmentId}.json`,
              ),
              "utf8",
            );
            return JSON.parse(journal) as Array<{ requestId?: string; event: string }>;
          },
          { timeout: 15_000 },
        )
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({ requestId, event: "permission-resolved" }),
          ]),
        );
      expect((await bookInbox()).outcomes.some((outcome) => outcome.requestId === requestId)).toBe(
        false,
      );
      await a.updateHost(registeredMini.registrationId, { enabled: true });
      await expect
        .poll(async () => (await bookInbox()).outcomes, { timeout: 15_000 })
        .toMatchObject([{ childAgentId, childServerId: destination, event: "finished" }]);
      expect(starts.filter((text) => text.includes(tracked.prompt))).toHaveLength(1);
      const terminal = (await bookInbox()).outcomes[0]!;
      expect(terminal.requestId).toBeUndefined();
      expect(starts.some((text) => text.includes("Outcome ID:"))).toBe(false);
      expect(
        (
          await mcp.callTool({
            name: "acknowledge_management_outcome",
            arguments: {
              outcomeId: terminal.id,
            },
          })
        ).structuredContent,
      ).toEqual({ handled: true });
      expect((await bookInbox()).outcomes).toEqual([]);
      const revoked = { assignmentId: randomUUID(), prompt: "revoked-before-dispatch" };
      await expect(dispatch(revoked)).resolves.toMatchObject({ state: "queued" });
      await b.manageDelegatedOperation({ kind: "revoke", grantId: grant.grantId });
      await expect(prove()).rejects.toMatchObject({ code: "permission_denied" });
      expect((await b.fetchAgent(lead.id))!.agent.pendingPermissions ?? []).toHaveLength(0);
      releaseAssigned();
      await expect
        .poll(() => readReceipt(revoked.assignmentId), { timeout: 15000 })
        .toMatchObject({ state: "rejected" });
      expect((await b.fetchAgent(lead.id))!.agent.pendingPermissions ?? []).toHaveLength(0);
      expect(starts.some((text) => text.includes(revoked.prompt))).toBe(false);
    } finally {
      releaseExisting();
      releaseAssigned();
      releaseManager();
      await Promise.allSettled([
        a.close(),
        b.close(),
        transport.close(),
        mcp.close(),
        miniMcp.close(),
        unrelatedMcp.close(),
      ]);
      await Promise.allSettled([book.close(), mini.close(), removeTempDir(directory)]);
    }
  },
);
