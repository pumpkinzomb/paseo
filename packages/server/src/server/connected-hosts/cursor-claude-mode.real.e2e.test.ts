import { homedir } from "node:os";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createPaseoApi } from "@getpaseo/client";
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
