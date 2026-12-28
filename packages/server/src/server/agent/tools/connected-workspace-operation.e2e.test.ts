import { mkdir, readFile, writeFile } from "node:fs/promises";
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
      const localTarget = (await source.findWorkspace(local.id))!;
      const httpCommand = `/usr/bin/python3 -B - <<'PY'
from http.server import HTTPServer,BaseHTTPRequestHandler
from http.client import HTTPConnection
class Handler(BaseHTTPRequestHandler):
 def do_GET(self):
  self.send_response(200)
  self.end_headers()
  self.wfile.write(b"neko-http-ok")
with HTTPServer(("127.0.0.1",0), Handler) as server:
 server.timeout=3
 client=HTTPConnection(*server.server_address,timeout=3)
 client.request("GET","/api/director")
 server.handle_request()
 print(client.getresponse().read().decode())
 client.close()
PY`;
      for (const targetScope of [
        { projectId: localTarget.projectId, workspaceId: local.id },
        ids,
      ]) {
        const processView = await bound.callTool({
          name: "run_reviewed_workspace_command",
          arguments: { ...targetScope, command: "ps -p $$ -o pid=" },
        });
        expect(processView.structuredContent, JSON.stringify(processView)).toMatchObject({
          ...targetScope,
          exitCode: 0,
          output: expect.stringMatching(/^\s*\d+\s*$/),
        });
        const http = await bound.callTool({
          name: "run_reviewed_workspace_command",
          arguments: { ...targetScope, command: httpCommand },
        });
        expect(http.structuredContent, JSON.stringify(http)).toMatchObject({
          ...targetScope,
          exitCode: 0,
          output: expect.stringContaining("neko-http-ok"),
        });
      }
      const reply = await command(bound);
      expect(reply.structuredContent, JSON.stringify(reply)).toMatchObject({ ...ids, exitCode: 0 });
      expect(await readFile(join(repo, "check.txt"), "utf8")).toBe("updated");
      execFileSync("git", ["init", "-q", repo]);
      const commit = await bound.callTool({
        name: "run_reviewed_workspace_command",
        arguments: {
          ...ids,
          command:
            "git add check.txt && git -c user.name=Test -c user.email=test@example.invalid commit -m fixture",
        },
      });
      expect(commit.structuredContent, JSON.stringify(commit)).toMatchObject({
        ...ids,
        exitCode: 0,
      });
      expect(
        execFileSync("git", ["-C", repo, "show", "HEAD:check.txt"], { encoding: "utf8" }),
      ).toBe("updated");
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
            fileAction: {
              action: "replace",
              path: "check.txt",
              text: "edited",
              expectedSha256: (read.structuredContent as { result: { sha256: string } }).result
                .sha256,
            },
          },
        });
      const changed = await replace();
      expect(changed.isError, JSON.stringify(changed)).not.toBe(true);
      expect((await replace()).isError).toBe(true);
      await destination.patchDaemonConfig({ projectWorkerDelegation: { [ids.projectId!]: false } });
      expect((await command(workerMcp)).isError).toBe(true);
      expect(await readFile(join(repo, "check.txt"), "utf8")).toBe("edited");
      expect((await command(bound)).structuredContent).toMatchObject({ exitCode: 0 });
      const file = (
        client: Client,
        fileAction: Record<string, string | number>,
        expectedSha256?: string,
      ) =>
        client.callTool({
          name: "run_reviewed_workspace_command",
          arguments: { ...ids, fileAction, expectedSha256 },
        });
      const long = "한글 '$()\\\n".repeat(16000);
      const largeFile = { action: "create", path: "large.txt", text: long };
      const largeCreated = await file(bound, largeFile);
      expect(largeCreated.isError, JSON.stringify(largeCreated)).not.toBe(true);
      expect(await readFile(join(repo, largeFile.path), "utf8")).toBe(long);
      const digest = (largeCreated.structuredContent as { result: { sha256: string } }).result
        .sha256;
      const range = { action: "read", path: "./large.txt", startLine: 151, endLine: 151 };
      expect(
        (await file(bound, { action: "read", path: range.path, offset: 151, limit: 1 }))
          .structuredContent,
      ).toMatchObject({
        result: {
          startLine: 151,
          text: long.split("\n")[150],
          nextStartLine: null,
          sha256: digest,
        },
      });
      expect((await file(bound, range)).structuredContent).toMatchObject({
        result: {
          startLine: 151,
          text: long.split("\n")[150],
          sha256: digest,
          nextStartLine: null,
        },
      });
      expect((await file(bound, { ...range, endLine: 260 })).structuredContent).toMatchObject({
        result: { nextStartLine: 251 },
      });
      expect(
        (await file(bound, { ...range, startLine: 251, endLine: 260 })).structuredContent,
      ).toMatchObject({
        result: { text: long.split("\n").slice(250, 260).join("\n"), nextStartLine: null },
      });
      const folder = join(repo, "paged");
      await mkdir(folder);
      for (let n = 0; n < 25; n++) await mkdir(join(folder, "item-" + String(n).padStart(2, "0")));
      const list = { action: "list", path: "./paged" };
      const first = (await file(bound, list)).structuredContent as {
        result: { nextOffset: number };
      };
      expect(first.result.nextOffset).toBe(24);
      expect(
        (await file(bound, { ...list, offset: first.result.nextOffset })).structuredContent,
      ).toMatchObject({
        result: { entries: [{ name: "item-24" }], nextOffset: null },
      });
      expect((await file(bound, { ...range, endLine: 150 })).isError).toBe(true);
      expect(
        (await file(bound, { action: "list", path: ".", offset: 3_000 })).structuredContent,
      ).toMatchObject({ result: { entries: [], nextOffset: null } });
      const wide = "한🧭".repeat(430);
      const big = { action: "read", path: "big.log", startLine: 2, endLine: 2 };
      const bigPath = join(repo, big.path);
      await writeFile(
        bigPath,
        "x".repeat(65535) + "🧭" + "y".repeat(240000) + "\r\n" + wide + "\r\nlast",
      );
      const page = (await file(bound, big)).structuredContent as {
        result: { text: string; sha256: string; nextStartColumn: number };
      };
      expect(page.result).toMatchObject({
        nextStartLine: 2,
        clippedLine: true,
        nextStartColumn: Array.from(page.result.text).length + 1,
      });
      const continuation = { ...big, startColumn: page.result.nextStartColumn };
      const rest = (await file(bound, continuation, page.result.sha256)).structuredContent as {
        result: { text: string };
      };
      expect(rest.result).toMatchObject({ nextStartLine: null, nextStartColumn: null });
      expect(page.result.text + rest.result.text).toBe(wide);
      await writeFile(bigPath, "updated\n" + wide);
      expect((await file(bound, continuation, page.result.sha256)).isError).toBe(true);
      const patch = { action: "patch", path: big.path, before: "updated", after: "changed" };
      expect((await file(bound, patch, page.result.sha256)).isError).toBe(true);
      const fresh = (await file(bound, big)).structuredContent as { result: { sha256: string } };
      expect((await file(bound, { ...patch, before: "한" }, fresh.result.sha256)).isError).toBe(
        true,
      );
      expect((await file(bound, patch, fresh.result.sha256)).structuredContent).toMatchObject({
        result: { action: "patch", path: big.path },
      });
      expect(await readFile(bigPath, "utf8")).toBe("changed\n" + wide);
      const largeReplacement = { ...largeFile, action: "replace", text: "x".repeat(256 * 1024) };
      expect((await file(bound, largeReplacement, digest)).isError).not.toBe(true);
      expect((await file(bound, { ...largeReplacement, text: long }, digest)).isError).toBe(true);
      expect(await readFile(join(repo, largeFile.path), "utf8")).toBe(largeReplacement.text);
      const commandReply = await bound.callTool({
        name: "run_reviewed_workspace_command",
        arguments: {
          ...ids,
          command: "printf large #" + "x".repeat(128 * 1024 - 14),
          timeoutMs: 90000,
        },
      });
      expect(commandReply.structuredContent, JSON.stringify(commandReply)).toMatchObject({
        exitCode: 0,
        output: "large",
      });
      const timed = await bound.callTool({
        name: "run_reviewed_workspace_command",
        arguments: { ...ids, cmd: "sleep 3", description: "timeout fixture", timeout_ms: 150 },
      });
      expect(timed.structuredContent, JSON.stringify(timed)).toMatchObject({ timedOut: true });
      await mkdir(join(repo, ".fixtures"));
      const path = ".fixtures/.gitignore";
      const create = { action: "create", path, text: "cache/" };
      expect((await file(workerMcp, create)).isError).toBe(true);
      const created = await file(bound, create);
      expect(created.isError, JSON.stringify(created)).not.toBe(true);
      expect((await file(workerMcp, { action: "read", path })).isError).toBe(true);
      const inspected = await bound.callTool({
        name: "inspect_workspace_files",
        arguments: { ...ids, query: { kind: "read", relativePath: path } },
      });
      expect(inspected.structuredContent, JSON.stringify(inspected)).toMatchObject({
        result: { text: "cache/" },
      });
      const readHidden = await file(bound, { action: "read", path });
      expect(readHidden.structuredContent, JSON.stringify(readHidden)).toMatchObject({
        result: { text: "cache/" },
      });
      const hash = (readHidden.structuredContent as { result: { sha256: string } }).result.sha256;
      const copied = ".fixtures/.second";
      expect(
        (await file(bound, { action: "copy", path, destination: copied }, hash)).isError,
      ).not.toBe(true);
      expect((await file(bound, { action: "replace", path, text: "out/" }, hash)).isError).not.toBe(
        true,
      );
      expect(await readFile(join(repo, path), "utf8")).toBe("out/");
      expect((await file(bound, { action: "delete", path: copied }, hash)).isError).not.toBe(true);
      await expect(readFile(join(repo, copied))).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        (await file(bound, { action: "create", path: "../outside", text: "bad" })).isError,
      ).toBe(true);
      await expect(readFile(join(leadDir, "check.txt"))).rejects.toMatchObject({ code: "ENOENT" });

      const background = {
        name: "run_reviewed_workspace_command",
        arguments: {
          ...ids,
          command: "sleep 1; printf finished >> once.txt; printf ready",
          run_in_background: true,
          timeout: 7200000,
        },
      };
      const started = await bound.callTool(background);
      expect(started.structuredContent, JSON.stringify(started)).toMatchObject({
        status: "running",
        reused: false,
      });
      const jobId = started.structuredContent!.jobId;
      const lookup = { name: background.name, arguments: { jobId } };
      expect((await bound.callTool(background)).structuredContent).toMatchObject({
        jobId,
        reused: true,
      });
      expect((await workerMcp.callTool(lookup)).isError).toBe(true);
      await vi.waitFor(
        async () => {
          const result = await bound.callTool(lookup);
          expect(result.structuredContent, JSON.stringify(result)).toMatchObject({
            status: "succeeded",
            notification: "queued",
            result: { exitCode: 0, output: "ready", serverId, workspaceId: remote.id },
          });
        },
        { timeout: 10000, interval: 250 },
      );
      expect(await readFile(join(repo, "once.txt"), "utf8")).toBe("finished");
      expect(
        book.daemon.agentManager
          .listAgentBackgroundWork(lead.id)
          .some((item) => item.id.includes(String(jobId))),
      ).toBe(false);
    } finally {
      await Promise.allSettled(mcpClients.map((client) => client.close()));
      await Promise.allSettled([source.close(), destination.close(), api.dispose()]);
      await Promise.allSettled([book.close(), mini.close()]);
    }
  },
);
