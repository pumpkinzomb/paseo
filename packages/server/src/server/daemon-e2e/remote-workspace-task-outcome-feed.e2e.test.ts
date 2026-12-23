import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { join } from "node:path";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { expect, test, vi } from "vitest";
import type { RemoteTaskOutcomeEvent } from "@getpaseo/protocol/remote-task-outcomes";
import { VoiceAssistantWebSocketServer } from "../websocket-server.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { ConnectedHosts } from "../connected-hosts/index.js";
import { createToolHosts } from "../agent/host-operations/index.js";

test(
  "the protected peer receives accepted exact-assignment outcomes, but not queued, unlinked or revoked status",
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
    const records = new Map<string, RemoteTaskOutcomeEvent[]>();
    const listeners = new Map<string, Set<(event: RemoteTaskOutcomeEvent) => void>>();
    function publish(
      assignmentId: string,
      workerId: string,
      workspaceId: string,
      event: RemoteTaskOutcomeEvent["event"],
    ) {
      const row = {
        id: createHash("sha256").update(randomUUID()).digest("hex"),
        assignmentId,
        childAgentId: workerId,
        childWorkspaceId: workspaceId,
        event,
        createdAt: new Date().toISOString(),
      };
      records.set(assignmentId, [...(records.get(assignmentId) ?? []), row]);
      for (const listener of listeners.get(assignmentId) ?? []) listener(row);
      return row;
    }
    const start = VoiceAssistantWebSocketServer.prototype.beginAcceptingConnections;
    const journal = vi
      .spyOn(VoiceAssistantWebSocketServer.prototype, "beginAcceptingConnections")
      .mockImplementation(function (this: VoiceAssistantWebSocketServer) {
        this.remoteWorkspaceTaskOutcomes = {
          snapshot: async (id) => records.get(id) ?? [],
          observe(id, listener) {
            const current = listeners.get(id) ?? new Set();
            current.add(listener);
            listeners.set(id, current);
            return () => {
              current.delete(listener);
              if (current.size === 0) listeners.delete(id);
            };
          },
        };
        start.call(this);
      });
    const agentClients = createTestAgentClients({
      onStartTurn: (prompt) => starts.push(String(prompt)),
      beforeTurnComplete: (prompt) => {
        if (String(prompt).includes("hold-existing")) return busy;
        return String(prompt).includes("hold-assignment") ? assigned : Promise.resolve();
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
    const a = direct(book);
    const b = direct(mini);
    const destination = mini.daemon.getServerId();
    const origin = book.daemon.getServerId();
    const connection = `127.0.0.1:${mini.port}`;
    const directory = await createTempDir("paseo-task-proof-route-");
    const transport = new ConnectedHosts({
      home: directory,
      self: { serverId: origin, label: "Book", version: "0.21.1" },
    });
    try {
      await Promise.all([a.connect(), b.connect()]);
      await a.addHost({ connection, expectedServerId: destination });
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
        labels: { "paseo.role": "assistant" },
      });
      const workspaceId = (await b.fetchAgent(lead.id))!.agent.workspaceId!;
      const projectId = (await b.findWorkspace(workspaceId))!.projectId;
      await a.updateAgent(manager.id, {
        projectLeadLink: { projectLeadId: lead.id, serverId: destination, linked: true },
      });
      const readScope = {
        subject: { originServerId: origin, originAgentId: manager.id },
        target: { destinationServerId: destination, workspaceId, projectId },
        action: "workspace.files.read" as const,
      };
      const response = await b.manageDelegatedOperation({
        kind: "issue-workspace-task",
        readScope,
        durationMs: 60000,
        taskObservation: true,
      });
      if (!response.result || !("grants" in response.result))
        throw Error(response.error ?? "No test grant");
      const { grant, credential } = response.result.grants.find(
        (item) => item.grant.scope.action === "workspace.task.observe",
      )!;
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
      const request = { scope: grant.scope, credential, bindingId, leadAgentId: lead.id };
      const prove = (input = request) =>
        hosts.useConfidential!(
          destination,
          (client) => client.proveRemoteWorkspaceTask(input),
          undefined,
          ["workspace.read"],
        );
      await expect(prove()).resolves.toMatchObject({ verified: true });
      const dispatch = (extra: { assignmentId: string; prompt: string }) =>
        hosts.useConfidential!(
          destination,
          (client) => client.dispatchRemoteWorkspaceTask({ ...request, ...extra }),
          undefined,
          ["workspace.write"],
        );
      const tracked = { assignmentId: randomUUID(), prompt: "hold-assignment" };
      const readReceipt = (id: string) =>
        readFile(join(mini.paseoHome, "remote-assignment-receipts", `${id}.json`), "utf8")
          .then((json) => JSON.parse(json) as { state: string; turnId?: string; proof: unknown })
          .catch(() => null);
      await b.sendAgentMessage(lead.id, "hold-existing");
      await expect
        .poll(() => starts.some((text) => text.includes("hold-existing")), { timeout: 15000 })
        .toBe(true);
      await expect(dispatch(tracked)).resolves.toMatchObject({ state: "queued" });
      const statusInput = { ...request, assignmentId: tracked.assignmentId };
      const reopen = (input = statusInput) =>
        hosts.useConfidential!(
          destination,
          async (client) => {
            const handle = client.observeRemoteWorkspaceTaskOutcomes(input);
            try {
              return await handle.ready;
            } finally {
              await handle.release();
            }
          },
          undefined,
          ["workspace.read"],
        );
      const unprotected = b.observeRemoteWorkspaceTaskOutcomes(statusInput);
      await expect(unprotected.ready).rejects.toMatchObject({ code: "permission_denied" });
      await unprotected.release();
      await expect(reopen({ ...statusInput, assignmentId: randomUUID() })).rejects.toMatchObject({
        code: "permission_denied",
      });
      await expect(reopen({ ...statusInput, bindingId: randomUUID() })).rejects.toMatchObject({
        code: "permission_denied",
      });

      const worker = randomUUID();
      const queuedStatus = publish(tracked.assignmentId, worker, workspaceId, "finished");
      await hosts.useConfidential!(
        destination,
        async (client) => {
          const handle = client.observeRemoteWorkspaceTaskOutcomes(statusInput);
          const events: RemoteTaskOutcomeEvent[] = [];
          const unsubscribe = handle.subscribe({
            snapshot: ({ events: rows }) => events.push(...rows),
            update: (message) => {
              if (message.type === "workspace.task.observe.outcomes.update")
                events.push(message.payload.event);
            },
          });
          try {
            await expect(handle.ready).resolves.toMatchObject({
              assignmentId: tracked.assignmentId,
              events: [],
            });
            expect(events).toEqual([]);
            releaseExisting();
            await expect
              .poll(() => readReceipt(tracked.assignmentId), { timeout: 15000 })
              .toMatchObject({ state: "accepted", turnId: expect.any(String) });
            const expected = publish(tracked.assignmentId, worker, workspaceId, "errored");
            publish(randomUUID(), worker, workspaceId, "closed");
            await expect.poll(() => events, { timeout: 15000 }).toEqual([expected]);
            expect(events).not.toContainEqual(queuedStatus);
          } finally {
            unsubscribe();
            await handle.release();
          }
        },
        undefined,
        ["workspace.read"],
      );
      expect(listeners.size).toBe(0);
      // Reattachment never discloses pre-acceptance rows, even if a faulty publisher stored one.
      const replayed = await reopen();
      expect(replayed.events).toHaveLength(1);
      expect(replayed.events[0]).toMatchObject({ event: "errored" });
      await hosts.useConfidential!(
        destination,
        async (client) => {
          const handle = client.observeRemoteWorkspaceTaskOutcomes(statusInput);
          let updates = 0;
          const unsubscribe = handle.subscribe({
            snapshot() {},
            update: () => {
              updates++;
            },
          });
          try {
            await handle.ready;
            await b.manageDelegatedOperation({ kind: "revoke", grantId: grant.grantId });
            publish(tracked.assignmentId, worker, workspaceId, "closed");
            await expect.poll(() => listeners.size, { timeout: 15000 }).toBe(0);
            expect(updates).toBe(0);
          } finally {
            unsubscribe();
            await handle.release().catch(() => undefined);
          }
        },
        undefined,
        ["workspace.read"],
      );
      await expect(reopen()).rejects.toMatchObject({ code: "permission_denied" });
    } finally {
      releaseExisting();
      releaseAssigned();
      journal.mockRestore();
      await Promise.allSettled([a.close(), b.close(), transport.close()]);
      await Promise.allSettled([book.close(), mini.close(), removeTempDir(directory)]);
    }
  },
);
