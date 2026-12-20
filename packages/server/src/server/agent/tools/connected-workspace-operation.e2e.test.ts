import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as edits from "./delegated-workspace-edit.js";
import { expect, test, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createPaseoApi } from "@getpaseo/client";
import { createTestPaseoDaemon } from "../../test-utils/paseo-daemon.js";

test.skipIf(process.platform !== "darwin")(
  "Lead writes across two connected daemons without a reporting link or a worker grant",
  { timeout: 90000 },
  async (t) => {
    const [book, mini] = await Promise.all([createTestPaseoDaemon(), createTestPaseoDaemon()]);
    const host = (port: number) => `127.0.0.1:${port}`;
    const source = createHostClient(host(book.port), { clientId: "files-book" });
    const destination = createHostClient(host(mini.port), { clientId: "files-mini" });
    const api = createPaseoApi(source);
    const mcpClients: Client[] = [];
    const mcp = async (id: string, bound = true) => {
      const client = new Client({ name: "remote-project-files-test", version: "1" });
      mcpClients.push(client);
      // Use the test daemon's current per-agent token registry. Production
      // issues this token only while preparing the interactive agent runtime.
      const manager = book.daemon.agentManager;
      const testTokens = Reflect.get(manager, "mcpTokenRegistry") as {
        issue(id: string): string;
      };
      const sign = (agentId: string) =>
        manager.getAgentMcpToken(agentId) ?? testTokens.issue(agentId);
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://${host(book.port)}/_internal/mcp/agents?callerAgentId=${id}`),
          bound ? { requestInit: { headers: { Authorization: "Bearer " + sign(id) } } } : {},
        ),
      );
      return client;
    };
    try {
      await Promise.all([source.connect(), destination.connect()]);
      const helper = join(mini.workDir, "editor");
      execFileSync("swiftc", [
        fileURLToPath(
          new URL("../../../../../desktop/native/delegated-workspace-edit.swift", import.meta.url),
        ),
        "-o",
        helper,
      ]);
      const apply = edits.applyProjectFileAction;
      const nativeEdit = edits.nativeWorkspaceFileEditor(helper);
      const spy = vi
        .spyOn(edits, "applyProjectFileAction")
        .mockImplementation((deps, scope, query) => apply({ ...deps, nativeEdit }, scope, query));
      t.onTestFinished(() => {
        spy.mockRestore();
      });
      const serverId = destination.getLastServerInfoMessage()!.serverId;
      await api.hosts.add({
        connection: host(mini.port),
        expectedServerId: serverId,
        label: "Mac mini",
      });
      await expect
        .poll(async () => (await api.hosts.list()).hosts[0]?.status, { timeout: 10000 })
        .toBe("online");
      const leadDir = join(book.workDir, "Management");
      const repo = join(mini.workDir, "FileFixture");

      await Promise.all([mkdir(leadDir), mkdir(repo)]);
      const local = (await source.createWorkspace({ source: { kind: "directory", path: leadDir } }))
        .workspace!;
      const remote = (
        await destination.createWorkspace({ source: { kind: "directory", path: repo } })
      ).workspace!;

      const target = (await destination.findWorkspace(remote.id))!;
      const lead = await source.createAgent({
        provider: "claude",
        cwd: leadDir,
        workspaceId: local.id,
        title: "관리 리드",
        labels: { "paseo.role": "assistant" },
      });
      const worker = await source.createAgent({
        provider: "claude",
        cwd: leadDir,
        workspaceId: local.id,
        title: "일반 작업자",
        labels: { "paseo.parent-agent-id": lead.id },
      });
      await expect(mcp(lead.id, false)).rejects.toThrow("Unauthorized");
      const [bound, workerMcp] = await Promise.all([mcp(lead.id), mcp(worker.id)]);
      const ids = { serverId, projectId: target.projectId, workspaceId: remote.id };

      const command = (client: Client) =>
        client.callTool({
          name: "run_reviewed_workspace_command",
          arguments: { ...ids, command: "printf updated > check.txt" },
        });
      expect(
        (await bound.listTools()).tools.some(
          (tool) => tool.name === "run_reviewed_workspace_command",
        ),
      ).toBe(true);
      expect((await command(workerMcp)).isError).toBe(true);
      await expect(readFile(join(repo, "check.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      const reply = await command(bound);
      expect(reply.structuredContent, JSON.stringify(reply)).toMatchObject({ ...ids, exitCode: 0 });
      expect(await readFile(join(repo, "check.txt"), "utf8")).toBe("updated");
      const read = await bound.callTool({
        name: "run_reviewed_workspace_command",
        arguments: { ...ids, fileAction: { action: "read", path: "check.txt" } },
      });
      expect(read.structuredContent).toMatchObject({ ...ids, result: { text: "updated" } });
      const replace = () =>
        bound.callTool({
          name: "run_reviewed_workspace_command",
          arguments: {
            ...ids,
            fileAction: { action: "replace", path: "check.txt", text: "edited" },
            expectedSha256: (read.structuredContent as { result: { sha256: string } }).result
              .sha256,
          },
        });
      const changed = await replace();
      expect(changed.isError, JSON.stringify(changed)).not.toBe(true);
      expect((await replace()).isError).toBe(true);
      await destination.patchDaemonConfig({ projectWorkerDelegation: { [ids.projectId!]: false } });
      expect((await command(bound)).isError).toBe(true);
      expect(await readFile(join(repo, "check.txt"), "utf8")).toBe("edited");
      await expect(readFile(join(leadDir, "check.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await Promise.allSettled(mcpClients.map((client) => client.close()));
      await Promise.allSettled([source.close(), destination.close(), api.dispose()]);
      await Promise.allSettled([book.close(), mini.close()]);
    }
  },
);
