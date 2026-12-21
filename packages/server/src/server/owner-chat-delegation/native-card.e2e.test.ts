import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdir, writeFile } from "node:fs/promises";

import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import { expect, test, vi } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const { exchange } = vi.hoisted(() => ({ exchange: vi.fn() }));
vi.mock("./native-ssh.js", () => ({ exchangeOwnerDelegation: exchange }));

const child = `
if (process.argv.includes("--version")) { console.log("cursor 1.0.0"); process.exit(0); }
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let active, number = 0;
const write = (m) => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    return write({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  }
  if (m.method === "cursor/list_available_models") {
    return write({ id: m.id, result: { models: [{ value: "test-model", name: "Test model", configOptions: [] }] } });
  }
  if (m.method === "session/new") {
    write({ id: m.id, result: { sessionId: "fixture",
      models: { currentModelId: "test-model", availableModels: [{ modelId: "test-model", name: "Test model" }] },
      modes: { currentModeId: "agent", availableModes: [{ id: "agent", name: "Agent" }] },
    } });
    return write({ method: "session/update", params: { sessionId: "fixture", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
  }
  if (m.method === "session/prompt") {
    const sessionId = m.params.sessionId, toolCallId = "tool-" + ++number;
    const kind = (m.params.prompt || []).some(x => x.text === "shell") ? "execute" : "edit";
    const toolCall = { toolCallId, title: "fixture", kind, status: "pending", ...(kind === "edit" ?
      { content: [{ type: "diff", path: "fixture.txt", oldText: "before", newText: "after" }] } :
      { rawInput: { command: "printf fixture" } }) };
    write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", ...toolCall } } });
    active = { rpc: "card-" + number, prompt: m.id, sessionId };
    return write({ id: active.rpc, method: "session/request_permission", params: {
      sessionId, toolCall, options: [
        { optionId: "once", name: "Allow once", kind: "allow_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "reject", name: "Reject once", kind: "reject_once" }
      ] } });
  }
  if (active && m.id === active.rpc && !m.method) {
    write({ method: "session/update", params: { sessionId: active.sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "selected:" + m.result.outcome.optionId },
    } } });
    write({ id: active.prompt, result: { stopReason: "end_turn" } });
    active = undefined;
    return;
  }
  if (m.method && m.id !== undefined) write({ id: m.id, error: { code: -32601, message: "Fixture does not implement " + m.method } });
});
`;

test(
  "authenticates and consumes exact native Cursor edit/shell cards without falling back to a persistent option",
  { timeout: 60_000 },
  async () => {
    const root = await createTempDir("neko-native-card-fixture-");
    const script = join(root, "cursor.cjs");
    await writeFile(script, child);
    const host = await createTestPaseoDaemon({
      providerCatalogRefreshTimeoutMs: 7500,
      providerOverrides: {
        cursor: {
          enabled: true,
          extends: "acp",
          label: "Cursor",
          command: [process.execPath, script],
        },
      },
    });
    const origin = await createTestPaseoDaemon();
    const originOwner = new DaemonClient({
      url: `ws://127.0.0.1:${origin.port}/ws`,
      clientId: "origin-owner",
      socketPath: origin.ownerEndpoint,
    });
    const address = "127.0.0.1:" + host.port;
    const unverified = createHostClient(address, { clientId: "unverified-card" });
    const owner = new DaemonClient({
      url: `ws://${address}/ws`,
      clientId: "native-card-owner",
      socketPath: host.ownerEndpoint,
    });
    const mcp = new Client({ name: "approval-fixture", version: "1" });
    try {
      await Promise.all([owner.connect(), unverified.connect(), originOwner.connect()]);
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", host.workDir, ...args], { stdio: "ignore" });
      git("init", "-b", "main");
      await writeFile(join(host.workDir, "fixture.txt"), "before");
      git("add", "fixture.txt");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "initial",
      );
      const workspace = (
        await owner.createWorkspace({ source: { kind: "directory", path: host.workDir } })
      ).workspace!;
      const serverId = owner.getLastServerInfoMessage()!.serverId;
      const sublead = await owner.createAgent({
        provider: "claude",
        cwd: host.workDir,
        workspaceId: workspace.id,
        labels: { "paseo.role": "assistant" },
      });
      const sign = (id: string) => host.daemon.agentManager.getAgentMcpToken(id);
      await mcp.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://${address}/_internal/mcp/agents?callerAgentId=${sublead.id}`),
          { requestInit: { headers: { Authorization: "Bearer " + sign(sublead.id) } } },
        ),
      );
      const result = await mcp.callTool({
        name: "create_workspace",
        arguments: {
          isolation: "worktree",
          worktreeSlug: "card-fixture",
          workspacePurpose: "task",
          baseBranch: "refs/heads/main",
        },
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const task = result.structuredContent as {
        workspaceId: string;
        cwd: string;
        parentWorkspaceId: string;
      };
      expect(task.parentWorkspaceId, JSON.stringify(task)).toBe(workspace.id);
      const worker = await owner.createAgent({
        provider: "cursor",
        providerOptions: { cursor_approval_mode: "manual" },
        modeId: "agent",
        cwd: task.cwd,
        workspaceId: task.workspaceId,
        labels: parentAddressLabels({ serverId, agentId: sublead.id }),
      });
      const agent = async () => (await owner.fetchAgent(worker.id))!.agent;
      async function card(text: string, kind: string) {
        await owner.sendAgentMessage(worker.id, text);
        await expect
          .poll(
            async () => {
              const a = await agent();
              return a.pendingPermissions.length || a.status;
            },
            { timeout: 10000 },
          )
          .toBe(1);
        const request = (await agent()).pendingPermissions[0]!;
        expect(request.name).toBe(kind);
        return request.id;
      }
      const edit = await card("edit", "edit");
      const reply = (
        id: string,
        actionId: string,
        workspaceId = task.workspaceId,
        client = owner,
      ) =>
        client.respondToPermissionAndWait(
          worker.id,
          id,
          {
            behavior: actionId === "reject" ? "deny" : "allow",
            selectedActionId: actionId,
          },
          2500,
          undefined,
          workspaceId,
        );
      await expect(reply(edit, "once", task.workspaceId, unverified)).rejects.toThrow();
      await expect(reply(edit, "once", "wrong")).rejects.toThrow();
      await expect(reply(edit, "always")).rejects.toThrow();
      expect((await agent()).pendingPermissions.map(({ id }) => id)).toEqual([edit]);
      await expect(reply(edit, "once")).resolves.toMatchObject({
        requestId: edit,
        resolution: { selectedActionId: "once" },
      });
      await expect
        .poll(async () => (await agent()).pendingPermissions.length, { timeout: 10000 })
        .toBe(0);
      const shell = await card("shell", "execute");
      const managerWorkspace = (
        await originOwner.createWorkspace({ source: { kind: "directory", path: origin.workDir } })
      ).workspace!;
      const manager = await originOwner.createAgent({
        provider: "claude",
        cwd: origin.workDir,
        workspaceId: managerWorkspace.id,
        labels: { "paseo.role": "assistant" },
      });
      const sourceReply = (
        requestId: string,
        selectedActionId = "once",
        rootAgentId = sublead.id,
        targetWorkspaceId = task.workspaceId,
        workerId = worker.id,
      ) =>
        originOwner.respondToPermissionAndWait(
          workerId,
          requestId,
          { behavior: selectedActionId === "reject" ? "deny" : "allow", selectedActionId },
          3000,
          undefined,
          targetWorkspaceId,
          { serverId, managerId: manager.id, rootAgentId, rootWorkspaceId: workspace.id },
        );
      await expect(sourceReply(shell)).rejects.toThrow();
      expect(exchange).not.toHaveBeenCalled();
      // The fixture replaces only the OS login hop, making the actual destination
      // owner credential and agent RPC run over real independent daemon sockets.
      exchange.mockImplementation(async (_hosts, expectedServerId, operation, authorized) => {
        expect(expectedServerId).toBe(serverId);
        expect(authorized()).toBe(true);
        const receipt = await owner.manageDelegatedOperation(operation);
        if (receipt.error || !receipt.result)
          throw Error(receipt.error ?? "no destination receipt");
        return receipt.result;
      });
      await origin.daemon.agentManager.rememberRemoteProjectLead(
        manager.id,
        {
          serverId,
          agentId: sublead.id,
          workspaceId: workspace.id,
          title: "registered sublead",
        },
        () => true,
      );
      await expect(reply(edit, "once")).rejects.toThrow();
      expect((await agent()).pendingPermissions.map(({ id }) => id)).toEqual([shell]);
      const foreignDir = join(root, "unrelated");
      await mkdir(foreignDir);
      const unrelated = (
        await owner.createWorkspace({ source: { kind: "directory", path: foreignDir } })
      ).workspace!;
      const foreignWorker = await owner.createAgent({
        provider: "cursor",
        providerOptions: { cursor_approval_mode: "manual" },
        modeId: "agent",
        cwd: foreignDir,
        workspaceId: unrelated.id,
        labels: parentAddressLabels({ serverId, agentId: sublead.id }),
      });
      await owner.sendAgentMessage(foreignWorker.id, "shell");
      const foreignPending = async () =>
        (await owner.fetchAgent(foreignWorker.id))!.agent.pendingPermissions;
      await expect.poll(async () => (await foreignPending()).length, { timeout: 10000 }).toBe(1);
      await expect(
        sourceReply(
          (await foreignPending())[0]!.id,
          "once",
          sublead.id,
          unrelated.id,
          foreignWorker.id,
        ),
      ).rejects.toThrow();
      expect(await foreignPending()).toHaveLength(1);
      await expect(sourceReply(shell)).resolves.toMatchObject({
        requestId: shell,
        resolution: { selectedActionId: "once" },
      });
      const shellAgain = await card("shell", "execute");
      await expect(sourceReply(shellAgain, "reject")).resolves.toMatchObject({
        requestId: shellAgain,
        resolution: { selectedActionId: "reject" },
      });
      await expect
        .poll(async () => (await agent()).pendingPermissions.length, { timeout: 10000 })
        .toBe(0);
      const timeline = await owner.fetchAgentTimeline(worker.id, { limit: 80 });
      expect(JSON.stringify(timeline)).toContain("selected:once");
      expect(JSON.stringify(timeline)).toContain("selected:reject");
    } finally {
      await mcp.close();
      await Promise.allSettled([owner.close(), unverified.close(), originOwner.close()]);
      await Promise.allSettled([host.close(), origin.close()]);
      await removeTempDir(root);
    }
  },
);
