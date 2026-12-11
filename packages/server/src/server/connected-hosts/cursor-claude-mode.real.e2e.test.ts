import { homedir } from "node:os";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createPaseoApi } from "@getpaseo/client";
import { parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import { createHostClient } from "@getpaseo/client/node";
import pino from "pino";
import { expect, test } from "vitest";
import { CodexAppServerAgentClient } from "../agent/providers/codex-app-server-agent.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test.runIf(process.env.NEKO_CURSOR_EXACT_MCP_REAL === "1")(
  "native Cursor can delegate to remote Claude default or Codex read-only without elevating",
  async () => {
    const origin = await createTestPaseoDaemon({
      mcpEnabled: true,
      providerOverrides: {
        cursor: {
          extends: "acp",
          label: "Cursor",
          enabled: true,
          command: [
            process.env.NEKO_CURSOR_AGENT ?? path.join(homedir(), ".local/bin/cursor-agent"),
            "acp",
          ],
        },
      },
    });
    let releaseFixture!: () => void;
    const holdFixture = new Promise<void>((done) => {
      releaseFixture = done;
    });
    const targetClients = createTestAgentClients({
      beforeTurnComplete: async (prompt) => {
        if (JSON.stringify(prompt).includes("ACTIVE_ARCHIVE_FIXTURE")) await holdFixture;
      },
      additionalModes: {
        codex: [
          { id: "read-only", label: "Read Only" },
          { id: "project-write", label: "Project Workspace" },
        ],
      },
    });
    targetClients.codex!.isCreateConfigUnattended = new CodexAppServerAgentClient(
      pino({ level: "silent" }),
    ).isCreateConfigUnattended;
    const target = await createTestPaseoDaemon({ agentClients: targetClients, mcpEnabled: true });
    const a = createHostClient("127.0.0.1:" + origin.port, {
      clientId: crypto.randomUUID(),
      reconnect: { enabled: false },
    });
    const b = createHostClient("127.0.0.1:" + target.port, {
      clientId: crypto.randomUUID(),
      reconnect: { enabled: false },
    });
    const originApi = createPaseoApi(a);
    const targetApi = createPaseoApi(b);
    const mcp = new Client({ name: "cursor-mode-test", version: "1" });
    const bound = new Client({ name: "cursor-project-worker-test", version: "1" });
    const worker = new Client({ name: "codex-project-worker-test", version: "1" });
    try {
      await a.connect();
      await b.connect();
      await originApi.hosts.add({ connection: "127.0.0.1:" + target.port });
      await expect
        .poll(async () => (await originApi.hosts.list()).hosts[0]?.status, { timeout: 10000 })
        .toBe("online");
      const serverId = (await originApi.hosts.list()).hosts[0]!.serverId!;
      const localWorkspace = await originApi.workspaces.create({
        source: { kind: "directory", path: origin.staticDir },
      });
      const remoteWorkspace = await targetApi.workspaces.create({
        source: { kind: "directory", path: target.staticDir },
      });
      const parent = await a.createAgent({
        provider: "cursor",
        cwd: origin.staticDir,
        workspaceId: localWorkspace.id,
        modeId: "agent",
        title: "Native cursor mode regression",
        labels: { "paseo.role": "assistant" },
      });
      await mcp.connect(
        new StreamableHTTPClientTransport(
          new URL("http://127.0.0.1:" + origin.port + "/mcp/agents?callerAgentId=" + parent.id),
        ),
      );
      const newWorker = (provider: string, modeId?: string, features?: Record<string, unknown>) =>
        mcp.callTool({
          name: "create_agent",
          arguments: {
            serverId,
            workspaceId: remoteWorkspace.id,
            title: "Mock remote worker",
            provider,
            initialPrompt: "Say test. Do not use tools.",
            ...(modeId ? { settings: { modeId, ...(features ? { features } : {}) } } : {}),
          },
        });
      const elevated = await newWorker("claude/claude-test", "auto");
      expect(elevated.isError, JSON.stringify(elevated)).toBe(true);
      expect(JSON.stringify(elevated)).toContain("more permissive mode");
      const normal = await newWorker("claude/claude-test");
      expect(normal.isError, JSON.stringify(normal)).not.toBe(true);
      const workerId = (normal.structuredContent as { agentId: string }).agentId;
      expect((await b.fetchAgent(workerId))?.agent.currentModeId).toBe("default");

      const codex = "codex/gpt-5.4";
      for (const mode of ["auto", "auto-review", "full-access"]) {
        const rejected = await newWorker(codex, mode);
        expect(rejected.isError, JSON.stringify(rejected)).toBe(true);
        expect(JSON.stringify(rejected)).toContain("settings.modeId='read-only'");
      }
      const unattended = await newWorker(codex, "read-only", { approval_policy: "never" });
      expect(unattended.isError, JSON.stringify(unattended)).toBe(true);
      const readOnly = await newWorker(codex);
      expect(readOnly.isError, JSON.stringify(readOnly)).not.toBe(true);
      const codexId = (readOnly.structuredContent as { agentId: string }).agentId;
      expect((await b.fetchAgent(codexId))?.agent.currentModeId).toBe("read-only");
      const peer = await b.createAgent({
        provider: "codex",
        model: "gpt-5.4",
        cwd: target.staticDir,
        workspaceId: remoteWorkspace.id,
        modeId: "auto",
        title: "Independent remote peer",
      });
      const send = (sessionMode?: string) =>
        mcp.callTool({
          name: "send_agent_prompt",
          arguments: {
            serverId,
            agentId: peer.id,
            prompt: "Share test status. Do not use tools.",
            activeTurnBehavior: "queue",
            notifyOnFinish: false,
            ...(sessionMode ? { sessionMode } : {}),
          },
        });
      const blocked = await send("full-access");
      expect(blocked.isError, JSON.stringify(blocked)).toBe(true);
      const ordinary = await send();
      expect(ordinary.isError, JSON.stringify(ordinary)).not.toBe(true);
      const redundant = await send("auto");
      expect(redundant.isError, JSON.stringify(redundant)).not.toBe(true);
      expect((await b.fetchAgent(peer.id))?.agent.currentModeId).toBe("auto");

      // Test-only access to the capability issuer normally used during native
      // launch. The unbound MCP connection above must never acquire this grant.
      const connectBound = async (client: Client, daemon: typeof origin, agentId: string) => {
        const issue = Reflect.get(daemon.daemon.agentManager, "mcpCallerTokenFor") as
          | ((agentId: string) => string)
          | undefined;
        if (!issue) throw new Error("MCP caller token issuer unavailable");
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL("http://127.0.0.1:" + daemon.port + "/mcp/agents?callerAgentId=" + agentId),
            { requestInit: { headers: { Authorization: "Bearer " + issue(agentId) } } },
          ),
        );
      };
      await connectBound(bound, origin, parent.id);
      const descriptor = await b.findWorkspace(remoteWorkspace.id);
      if (!descriptor?.projectId) throw new Error("Target test project missing");
      const projectId = descriptor.projectId;
      const createProjectWorker = (settings?: {
        modeId: string;
        features?: Record<string, unknown>;
      }) =>
        bound.callTool({
          name: "create_agent",
          arguments: {
            serverId,
            workspaceId: remoteWorkspace.id,
            title: "Owner delegated test worker",
            provider: codex,
            initialPrompt: "Inspect only test fixtures.",
            ...(settings ? { settings } : {}),
          },
        });
      const beforeGrant = await createProjectWorker({ modeId: "project-write" });
      expect(beforeGrant.isError, JSON.stringify(beforeGrant)).toBe(true);
      await b.patchDaemonConfig({ projectWorkerDelegation: { [projectId]: true } });
      const unbound = await newWorker(codex, "project-write");
      expect(unbound.isError, JSON.stringify(unbound)).toBe(true);
      const fullAccessStillBlocked = await createProjectWorker({ modeId: "full-access" });
      expect(fullAccessStillBlocked.isError).toBe(true);
      const widenedNetworkStillBlocked = await createProjectWorker({
        modeId: "project-write",
        features: { sandbox_workspace_write: { network_access: true } },
      });
      expect(widenedNetworkStillBlocked.isError).toBe(true);
      const ordinaryProjectWorker = await createProjectWorker();
      expect(ordinaryProjectWorker.isError, JSON.stringify(ordinaryProjectWorker)).not.toBe(true);
      const ordinaryId = (ordinaryProjectWorker.structuredContent as { agentId: string }).agentId;
      expect((await b.fetchAgent(ordinaryId))?.agent.currentModeId).toBe("project-write");
      await b.waitForFinish(ordinaryId, 10000);
      const created = await createProjectWorker({ modeId: "auto" });
      expect(created.isError, JSON.stringify(created)).not.toBe(true);
      const delegatedId = (created.structuredContent as { agentId: string }).agentId;
      expect((await b.fetchAgent(delegatedId))?.agent.currentModeId).toBe("project-write");
      await b.waitForFinish(delegatedId, 10000);
      await connectBound(worker, target, delegatedId);
      const reconfigureWorker = await worker.callTool({
        name: "set_agent_mode",
        arguments: { agentId: delegatedId, modeId: "auto" },
      });
      expect(reconfigureWorker.isError).toBe(true);
      const redelegate = await worker.callTool({
        name: "create_agent",
        arguments: {
          provider: codex,
          title: "No onward grant",
          initialPrompt: "No work",
          settings: { modeId: "auto" },
        },
      });
      expect(redelegate.isError).toBe(true);

      const outsidePath = path.join(target.staticDir, "outside-project");
      await mkdir(outsidePath);
      const outside = await targetApi.workspaces.create({
        source: { kind: "directory", path: outsidePath },
      });
      const outsideDescriptor = await b.findWorkspace(outside.id);
      expect(outsideDescriptor?.projectId).not.toBe(projectId);
      await expect(
        b.createAgent({
          provider: "codex",
          model: "gpt-5.4",
          cwd: outsidePath,
          modeId: "project-write",
          workspaceId: outside.id,
          delegationProjectId: projectId,
        }),
      ).rejects.toThrow("Project worker permission changed");
      const outsideAgent = await b.createAgent({
        provider: "codex",
        model: "gpt-5.4",
        cwd: outsidePath,
        modeId: "read-only",
        workspaceId: outside.id,
      });
      const archiveOutside = await worker.callTool({
        name: "archive_agent",
        arguments: { agentId: outsideAgent.id },
      });
      expect(archiveOutside.isError).toBe(true);
      const fixture = await b.createAgent({
        provider: "codex",
        model: "gpt-5.4",
        cwd: target.staticDir,
        workspaceId: remoteWorkspace.id,
        modeId: "read-only",
        title: "Finished archive fixture",
        initialPrompt: "Fixture task is complete.",
      });
      await b.waitForFinish(fixture.id, 10000);
      const childFixture = await b.createAgent({
        provider: "codex",
        model: "gpt-5.4",
        cwd: target.staticDir,
        workspaceId: remoteWorkspace.id,
        modeId: "read-only",
        title: "Active child fixture",
        labels: { "paseo.parent-agent-id": fixture.id, "paseo.parent-server-id": serverId },
        initialPrompt: "ACTIVE_ARCHIVE_FIXTURE",
      });
      await expect
        .poll(async () => (await b.fetchAgent(childFixture.id))?.agent.status, { timeout: 10000 })
        .toBe("running");
      const deniedActive = await worker.callTool({
        name: "archive_agent",
        arguments: { agentId: childFixture.id },
      });
      expect(deniedActive.isError).toBe(true);
      const archived = await worker.callTool({
        name: "archive_agent",
        arguments: { agentId: fixture.id },
      });
      expect(archived.structuredContent, JSON.stringify(archived)).toMatchObject({ success: true });
      expect((await b.fetchAgent(childFixture.id))?.agent).toMatchObject({
        status: "running",
        archivedAt: null,
      });
      releaseFixture();
      const verifiedByCursor = await bound.callTool({
        name: "get_agent_status",
        arguments: { serverId, agentId: fixture.id },
      });
      expect(verifiedByCursor.structuredContent).toMatchObject({
        snapshot: { id: fixture.id, archivedAt: expect.any(String) },
      });
      const reportMarker = "Archived completed test session " + fixture.id;
      const report = await bound.callTool({
        name: "send_agent_prompt",
        arguments: { serverId, agentId: delegatedId, prompt: reportMarker, notifyOnFinish: false },
      });
      expect(report.isError, JSON.stringify(report)).not.toBe(true);
      await b.waitForFinish(delegatedId, 10000);
      const observedByCursor = await bound.callTool({
        name: "get_agent_activity",
        arguments: { serverId, agentId: delegatedId },
      });
      expect(JSON.stringify(observedByCursor)).toContain(reportMarker);
      const inventory = await bound.callTool({
        name: "list_agents",
        arguments: { serverId, includeArchived: true },
      });
      expect(JSON.stringify(inventory)).toContain(fixture.id);
      expect((await b.fetchAgent(fixture.id))?.agent.archivedAt).toBeTruthy();
      await b.patchDaemonConfig({ projectWorkerDelegation: { [projectId]: false } });
      expect((await createProjectWorker({ modeId: "project-write" })).isError).toBe(true);
    } finally {
      releaseFixture();
      await Promise.all(
        [mcp, bound, worker].map((client) => client.close().catch(() => undefined)),
      );
      await Promise.all([originApi.dispose(), targetApi.dispose()]);
      await Promise.all([a.close(), b.close()]);
      await Promise.all([origin.close(), target.close()]);
    }
  },
  100_000,
);

test.runIf(process.env.NEKO_CODEX_PROJECT_NATIVE === "1")(
  "native Codex project worker lists hosts and writes inside an isolated workspace",
  async () => {
    const clients = createTestAgentClients();
    clients.codex = new CodexAppServerAgentClient(pino({ level: "silent" }));
    const daemon = await createTestPaseoDaemon({ agentClients: clients, mcpEnabled: true });
    const host = createHostClient("127.0.0.1:" + daemon.port, {
      clientId: crypto.randomUUID(),
      reconnect: { enabled: false },
    });
    const api = createPaseoApi(host);
    try {
      await host.connect();
      const workspace = await api.workspaces.create({
        source: { kind: "directory", path: daemon.staticDir },
      });
      const descriptor = await host.findWorkspace(workspace.id);
      if (!descriptor?.projectId) throw new Error("Target test project missing");
      const projectId = descriptor.projectId;
      await host.patchDaemonConfig({ projectWorkerDelegation: { [projectId]: true } });
      const probe = await host.createAgent({
        provider: "codex",
        cwd: daemon.staticDir,
        workspaceId: workspace.id,
        modeId: "project-write",
        delegationProjectId: projectId,
        thinkingOptionId: "low",
        title: "Isolated native worker regression",
        initialPrompt:
          "This directory contains only test fixtures. First call the built-in paseo list_hosts MCP tool exactly once. " +
          "After the tool has returned, write exactly nekoworker-ok without a trailing newline to the relative file neko-permission-proof.txt. " +
          "Then read back that file and reply with the exact text. Do not use network or access any path outside this workspace.",
      });
      expect((await host.fetchAgent(probe.id))?.agent.currentModeId).toBe("project-write");
      await expect
        .poll(
          async () => {
            const fetched = await host.fetchAgent(probe.id);
            expect(fetched?.agent.pendingPermissions).toHaveLength(0);
            return fetched?.agent.status;
          },
          { timeout: 65_000, interval: 500 },
        )
        .toBe("idle");
      const timeline = await host.fetchAgentTimeline(probe.id, { limit: 50 });
      expect(
        timeline.entries.some(
          ({ item }) =>
            item.type === "tool_call" &&
            item.status === "completed" &&
            /list_hosts/.test(JSON.stringify(item)),
        ),
        JSON.stringify(timeline.entries.map(({ item }) => item)),
      ).toBe(true);
      expect(await readFile(path.join(daemon.staticDir, "neko-permission-proof.txt"), "utf8")).toBe(
        "nekoworker-ok",
      );
    } finally {
      await api.dispose();
      await host.close();
      await daemon.close();
    }
  },
  85_000,
);

test.runIf(process.env.NEKO_COMPLETE_CLEANUP_NATIVE === "1")(
  "native Cursor delegates to native Codex and gets completed archive evidence without cards",
  async () => {
    const origin = await createTestPaseoDaemon({
      providerOverrides: {
        cursor: {
          extends: "acp",
          label: "Cursor",
          enabled: true,
          command: [
            process.env.NEKO_CURSOR_AGENT ?? path.join(homedir(), ".local/bin/cursor-agent"),
            "acp",
          ],
        },
      },
    });
    const clients = createTestAgentClients({ supportsMcpServers: true });
    clients.codex = new CodexAppServerAgentClient(pino({ level: "silent" }));
    const target = await createTestPaseoDaemon({ agentClients: clients });
    const a = createHostClient("127.0.0.1:" + origin.port, { clientId: crypto.randomUUID() });
    const b = createHostClient("127.0.0.1:" + target.port, { clientId: crypto.randomUUID() });
    const oa = createPaseoApi(a);
    const ta = createPaseoApi(b);
    try {
      await a.connect();
      await b.connect();
      await oa.hosts.add({ connection: "127.0.0.1:" + target.port });
      await expect.poll(async () => (await oa.hosts.list()).hosts[0]?.status).toBe("online");
      const serverId = (await oa.hosts.list()).hosts[0]!.serverId!;
      const local = await oa.workspaces.create({
        source: { kind: "directory", path: origin.staticDir },
      });
      const remote = await ta.workspaces.create({
        source: { kind: "directory", path: target.staticDir },
      });
      const projectId = (await b.findWorkspace(remote.id))!.projectId;
      await b.patchDaemonConfig({ projectWorkerDelegation: { [projectId]: true } });
      const finished = await b.createAgent({
        provider: "claude",
        cwd: target.staticDir,
        workspaceId: remote.id,
        modeId: "default",
        title: "Exactly one completed disposable archive target",
        initialPrompt: "Fixture transcript NEKO_ARCHIVE_TRANSCRIPT_SENTINEL",
      });
      await b.waitForFinish(finished.id, 10000);
      const storedBefore = (await b.fetchAgentTimeline(finished.id, { storedOnly: true })).entries;
      expect(
        storedBefore.some(({ item }) => item.type === "assistant_message" && Boolean(item.text)),
      ).toBe(true);
      const siblingPath = await mkdir(path.join(target.staticDir, "outside-project"), {
        recursive: true,
      });
      if (!siblingPath) throw Error("Fixture outside-project directory already existed");
      const other = await ta.workspaces.create({
        source: { kind: "directory", path: siblingPath },
      });
      const otherProjectId = (await b.findWorkspace(other.id))!.projectId;
      expect(otherProjectId).not.toBe(projectId);
      const protectedSession = await b.createAgent({
        provider: "claude",
        cwd: siblingPath,
        workspaceId: other.id,
        title: "Untouched outside-project fixture",
      });
      await ta.workspaces.ref(remote.id).terminals.create({
        name: "neko-target-terminal",
        command: process.execPath,
        args: ["-e", "process.stdin.resume()"],
      });
      await ta.workspaces.ref(other.id).terminals.create({
        name: "neko-outside-terminal",
        command: process.execPath,
        args: ["-e", "process.stdin.resume()"],
      });
      const lead = await a.createAgent({
        provider: "cursor",
        modeId: "agent",
        cwd: origin.staticDir,
        workspaceId: local.id,
        labels: { "paseo.role": "assistant" },
        title: "Isolated cleanup lead",
      });
      await a.sendMessage(
        lead.id,
        [
          "You are in a disposable fixture. Call MCP paseo delegate_project_worker exactly once with the arguments below.",
          "Do not ask for clarification, do not use shell, and do not call generic create_agent if it fails.",
          "You will get a tool completion notification after the worker is done. In response to that notification, check the exact archived target using get_agent_status on the destination, then reply NEKO_LEAD_ARCHIVE_CONFIRMED only if it was archived and the worker reported success.",
          JSON.stringify({
            serverId,
            workspaceId: remote.id,
            provider: process.env.NEKO_CLEANUP_CODEX_MODEL ?? "codex/gpt-6.2-sol",
            title: "Native delegated archive fixture",
            idempotencyKey: "native-archive-exact-fixture",
            initialPrompt: [
              "This is an isolated workspace containing only disposable fixtures. Do not use shell or network.",
              'First call paseo list_terminals with {"all":true}. Confirm it shows neko-target-terminal and NOT neko-outside-terminal.',
              `Then call paseo archive_agent with agentId=${finished.id}, exactly once. Do not archive anyone else.`,
              "After its successful response, reply exactly NEKO_NATIVE_ARCHIVE_CONFIRMED. If either check fails, report the error without reporting success.",
            ].join("\n"),
          }),
        ].join("\n"),
      );

      const reportMarker = "NEKO_LEAD_ARCHIVE_CONFIRMED";
      const inspectTurns = async () => {
        expect((await a.fetchAgent(lead.id))!.agent.pendingPermissions).toHaveLength(0);
        const entries = (await b.fetchAgents()).entries;
        const workers = entries
          .map((entry) => entry.agent)
          .filter((agent) => agent.title === "Native delegated archive fixture");
        expect(workers.length).toBeLessThanOrEqual(1);
        if (!workers[0]) return false;
        const worker = workers[0]!;
        expect(worker.currentModeId).toBe("project-write");
        expect((await b.fetchAgent(worker.id))!.agent.pendingPermissions).toHaveLength(0);
        const liveResult = await a.fetchAgentTimeline(lead.id, { limit: 80 });
        return (
          liveResult.entries.some(
            ({ item }) => item.type === "assistant_message" && item.text.includes(reportMarker),
          ) && Boolean((await b.fetchAgent(finished.id))?.agent.archivedAt)
        );
      };
      try {
        await expect.poll(inspectTurns, { timeout: 140_000, interval: 800 }).toBe(true);
      } catch (error) {
        // Report only fixture checkpoints, never provider response text or tool arguments.
        const safe = await (async () => {
          const leadState = (await a.fetchAgent(lead.id))?.agent;
          const workers = (await b.fetchAgents()).entries
            .map(({ agent }) => agent)
            .filter((agent) => agent.title === "Native delegated archive fixture");
          const summarize = (
            entries: Awaited<ReturnType<typeof a.fetchAgentTimeline>>["entries"],
          ) => {
            const calls = entries.flatMap(({ item }) =>
              item.type === "tool_call" ? [{ name: item.name, status: item.status }] : [],
            );
            return {
              delegate: calls
                .filter((call) => call.name.includes("delegate_project_worker"))
                .map((call) => call.status),
              listTerminals: calls
                .filter((call) => call.name.includes("list_terminals"))
                .map((call) => call.status),
              archive: calls
                .filter((call) => call.name.includes("archive_agent"))
                .map((call) => call.status),
              messages: entries.filter(({ item }) => item.type === "assistant_message").length,
              errors: entries.filter(({ item }) => String(item.type) === "error").length,
              leadReport: entries.some(
                ({ item }) => item.type === "assistant_message" && item.text.includes(reportMarker),
              ),
            };
          };
          const [leadTimeline, workerTimeline, archive] = await Promise.all([
            a.fetchAgentTimeline(lead.id, { limit: 80 }),
            workers[0] ? b.fetchAgentTimeline(workers[0].id, { limit: 80 }) : null,
            b.fetchAgent(finished.id),
          ]);
          return {
            leadPermissions: leadState?.pendingPermissions.length,
            workerCount: workers.length,
            workerMode: workers[0]?.currentModeId,
            archived: Boolean(archive?.agent.archivedAt),
            lead: summarize(leadTimeline.entries),
            worker: workerTimeline ? summarize(workerTimeline.entries) : null,
          };
        })().catch(() => ({ diagnosticUnavailable: true }));
        throw new Error("Native archive checkpoints: " + JSON.stringify(safe), { cause: error });
      }
      const worker = (await b.fetchAgents()).entries
        .map((entry) => entry.agent)
        .find((agent) => agent.title === "Native delegated archive fixture")!;
      const thread = await b.fetchAgentTimeline(worker.id, { limit: 80 });
      const completedCalls = thread.entries
        .map(({ item }) => item)
        .filter((item) => item.type === "tool_call" && item.status === "completed");
      const terminalResult = completedCalls.find((item) =>
        /list_terminals/.test(JSON.stringify(item)),
      );
      expect(terminalResult).toBeDefined();
      expect(JSON.stringify(terminalResult)).toContain("neko-target-terminal");
      expect(JSON.stringify(terminalResult)).not.toContain("neko-outside-terminal");
      expect(
        completedCalls.filter((item) => /archive_agent/.test(JSON.stringify(item))),
      ).toHaveLength(1);
      expect((await b.fetchAgent(protectedSession.id))?.agent.archivedAt).toBeNull();
      expect(
        (await b.fetchAgentTimeline(finished.id, { storedOnly: true })).entries.map(
          ({ item }) => item,
        ),
      ).toEqual(storedBefore.map(({ item }) => item));

      // The Lead itself uses the same tool and arguments as the normal UI flow.
      await a.waitForFinish(lead.id, 10000);
      const workerTranscript = (await b.fetchAgentTimeline(worker.id, { storedOnly: true }))
        .entries;
      expect(workerTranscript.length).toBeGreaterThan(0);
      await a.sendMessage(
        lead.id,
        "The disposable worker is finished. Directly call MCP paseo archive_agent exactly once with " +
          JSON.stringify({ serverId, agentId: worker.id }) +
          ". Do not create or delegate to another worker or use the shell. " +
          "Verify its archived state with get_agent_status and report NEKO_DIRECT_REMOTE_ARCHIVE_VERIFIED.",
      );
      await expect
        .poll(
          async () => {
            expect((await a.fetchAgent(lead.id))!.agent.pendingPermissions).toHaveLength(0);
            const timeline = await a.fetchAgentTimeline(lead.id, { limit: 120 });
            return (
              Boolean((await b.fetchAgent(worker.id))?.agent.archivedAt) &&
              timeline.entries.some(
                ({ item }) =>
                  item.type === "assistant_message" &&
                  item.text.includes("NEKO_DIRECT_REMOTE_ARCHIVE_VERIFIED"),
              )
            );
          },
          { timeout: 60_000 },
        )
        .toBe(true);
      const directTimeline = await a.fetchAgentTimeline(lead.id, { limit: 120 });
      const directCalls = directTimeline.entries
        .map(({ item }) => item)
        .filter((item) => item.type === "tool_call" && item.status === "completed");
      expect(
        new Set(
          directCalls
            .filter(
              (item) =>
                /archive_agent/.test(JSON.stringify(item)) &&
                JSON.stringify(item).includes(worker.id) &&
                !/delegate_project_worker/.test(item.name),
            )
            .map((item) => item.callId),
        ).size,
        directCalls.map((item) => item.name).join(", "),
      ).toBe(1);
      expect(
        (await b.fetchAgentTimeline(worker.id, { storedOnly: true })).entries.map(
          ({ item }) => item,
        ),
      ).toEqual(workerTranscript.map(({ item }) => item));
      expect((await b.fetchAgent(protectedSession.id))?.agent.archivedAt).toBeNull();

      // Exercise the actual Cursor callback for the dedicated review tool.
      // A fake provider request supplies a known harmless, tagged fixture.
      await a.waitForFinish(lead.id, 10000);
      const waiting = await b.createAgent({
        provider: "claude",
        cwd: target.staticDir,
        workspaceId: remote.id,
        modeId: "default",
        title: "Disposable remote review fixture",
        initialPrompt: "NEKO_DELEGATED_REVIEW_FIXTURE",
        labels: parentAddressLabels({
          agentId: lead.id,
          serverId: a.getLastServerInfoMessage()!.serverId,
        }),
      });
      await expect
        .poll(async () => (await b.fetchAgent(waiting.id))?.agent.pendingPermissions.length)
        .toBe(1);
      const requestId = (await b.fetchAgent(waiting.id))!.agent.pendingPermissions[0]!.id;
      await a.sendMessage(
        lead.id,
        "Call only the MCP paseo review_remote_permission tool once with " +
          JSON.stringify({ serverId, agentId: waiting.id, requestId, decision: "allow" }) +
          ". This is an authorized harmless test fixture. Do not call respond_to_permission or ask for confirmation.",
      );
      await expect
        .poll(
          async () => {
            expect((await a.fetchAgent(lead.id))!.agent.pendingPermissions).toHaveLength(0);
            return (await b.fetchAgent(waiting.id))?.agent.pendingPermissions.length;
          },
          { timeout: 45_000 },
        )
        .toBe(0);
      await b.waitForFinish(waiting.id, 10000);
      await expect
        .poll(
          async () => {
            const requestedLead = await a.fetchAgent(lead.id);
            expect(requestedLead?.agent.pendingPermissions).toHaveLength(0);
            const leadEnd = await a.fetchAgentTimeline(lead.id, { limit: 80 });
            return leadEnd.entries.some(
              ({ item }) =>
                item.type === "tool_call" &&
                item.status === "completed" &&
                /review_remote_permission/.test(JSON.stringify(item)),
            );
          },
          { timeout: 15_000 },
        )
        .toBe(true);
    } finally {
      await Promise.all([oa.dispose(), ta.dispose()]);
      await Promise.all([a.close(), b.close()]);
      await Promise.all([origin.close(), target.close()]);
    }
  },
  230_000,
);
