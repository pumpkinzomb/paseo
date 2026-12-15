import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createHostClient } from "@getpaseo/client/node";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  editorPathForBundledExecutable,
  nativeWorkspaceFileEditor,
} from "../agent/tools/delegated-workspace-edit.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const { exchange, native } = vi.hoisted(() => ({
  exchange: vi.fn(),
  native: { executable: "" },
}));
vi.mock("./native-ssh.js", () => ({ exchangeOwnerDelegation: exchange }));
vi.mock("../agent/tools/delegated-workspace-edit.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../agent/tools/delegated-workspace-edit.js")>();
  return {
    ...actual,
    applyProjectFileAction: ((deps, scope, query) =>
      actual.applyProjectFileAction(
        { ...deps, nativeEdit: actual.nativeWorkspaceFileEditor(native.executable) }, scope, query,
      )) as typeof actual.applyProjectFileAction,
    editDelegatedWorkspaceFile: ((deps, scope, query) =>
      actual.editDelegatedWorkspaceFile(
        {
          ...deps,
          nativeEdit: actual.nativeWorkspaceFileEditor(native.executable),
        },
        scope,
        query,
      )) as typeof actual.editDelegatedWorkspaceFile,
  };
});

test("the native daemon and embedded Electron worker resolve the same outer signed helper", () => {
  const bundle = "/Volumes/workspace/Paseo.app/Contents";
  const expected = bundle + "/Helpers/paseo-delegated-workspace-edit";
  expect(editorPathForBundledExecutable(bundle + "/MacOS/Paseo")).toBe(expected);
  expect(
    editorPathForBundledExecutable(
      bundle + "/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)",
    ),
  ).toBe(expected);
  expect(editorPathForBundledExecutable("/usr/local/bin/node")).toBeNull();
  expect(editorPathForBundledExecutable(bundle + "/../Contents/MacOS/Paseo")).toBeNull();
});

function findEditGrant(
  grants: Array<{
    grant: { expiresAt: number | string; scope: { action: string }; grantId: string };
  }>,
) {
  expect(new Set(grants.map(({ grant }) => grant.expiresAt)).size).toBe(1);
  return grants.find(({ grant }) => grant.scope.action === "workspace.files.edit")!.grant.grantId;
}

function readTaskResult(directory: string) {
  return readFile(join(directory, "task-result.txt"), "utf8").catch(() => null);
}

describe.skipIf(process.platform !== "darwin")("owner delegated bounded source edits", () => {
  let scratch: string;
  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), "neko-native-edit-e2e-"));
    native.executable = join(scratch, "edit-helper");
    await promisify(execFile)(
      "/usr/bin/swiftc",
      [
        "-o",
        native.executable,
        fileURLToPath(
          new URL("../../../../desktop/native/delegated-workspace-edit.swift", import.meta.url),
        ),
      ],
      { timeout: 50_000 },
    );
  }, 55_000);
  afterAll(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  test.each([
    ["local", false],
    ["remote", false],
    ["local", true],
    ["remote", true],
  ] as const)(
    "real owner chat grants the exact %s edit (task bundle: %s)",
    { timeout: 70_000 },
    async (route, taskBundle) => {
      const book = await createTestPaseoDaemon();
      const targetDaemon = route === "remote" ? await createTestPaseoDaemon() : book;
      const address = (port: number) => `127.0.0.1:${port}`;
      const source = createHostClient(address(book.port), { clientId: "editor-book" });
      const target = createHostClient(address(targetDaemon.port), { clientId: "editor-target" });
      const owner = (host: typeof book, clientId: string) =>
        new DaemonClient({
          url: `ws://${address(host.port)}/ws`,
          clientId,
          localCredential: async () =>
            (await readFile(join(host.paseoHome, "local-credential"), "utf8")).trim(),
        });
      const bookOwner = owner(book, "editor-native-book");
      const targetOwner = owner(targetDaemon, "editor-native-target");
      const api = createPaseoApi(source);
      const mcp = new Client({ name: "exact-file-edit", version: "1" });
      try {
        await Promise.all([
          source.connect(),
          target.connect(),
          bookOwner.connect(),
          targetOwner.connect(),
        ]);
        const serverId = target.getLastServerInfoMessage()!.serverId;
        let grantId: string | undefined;
        if (route === "remote") {
          await api.hosts.add({
            connection: address(targetDaemon.port),
            expectedServerId: serverId,
            label: "Mac mini",
          });
          await expect.poll(async () => (await api.hosts.list()).hosts[0]?.status).toBe("online");
          exchange.mockImplementation(async (_hosts, actual, operation, authorized) => {
            expect(actual).toBe(serverId);
            expect(authorized()).toBe(true);
            const result = await targetOwner.manageDelegatedOperation(operation);
            if (result.error || !result.result)
              throw Error("Synthetic target owner refused the grant");
            if ("grant" in result.result) grantId = result.result.grant.grantId;
            if ("grants" in result.result) {
              grantId = findEditGrant(result.result.grants);
            }
            return result.result;
          });
        }
        const register = async (host: typeof book, client: typeof source, name: string) => {
          const directory = join(host.workDir, name);
          await mkdir(directory);
          const ws = (
            await client.createWorkspace({ source: { kind: "directory", path: directory } })
          ).workspace!;
          return {
            projectId: (await client.findWorkspace(ws.id))!.projectId,
            workspaceId: ws.id,
            directory,
          };
        };
        const leadWs = await register(book, source, "Management");
        const fixture = await register(targetDaemon, target, "EditFixture");
        const sibling = await register(targetDaemon, target, "SiblingFixture");
        const original = 'export const value = "한글";\n';
        const updated = 'export const value = "폰";\n';
        const exact = (dir: string, name = "file.ts") => join(dir, name);
        await Promise.all([
          writeFile(exact(fixture.directory), original),
          writeFile(exact(fixture.directory, ".env"), original),
          writeFile(exact(sibling.directory), original),
          writeFile(exact(fixture.directory, "ambiguous.ts"), original.repeat(2)),
        ]);
        await link(exact(sibling.directory), exact(fixture.directory, "hard.ts"));
        await symlink(exact(sibling.directory), exact(fixture.directory, "link.ts"));
        await symlink(sibling.directory, join(fixture.directory, "escapeFolder"));
        const lead = await source.createAgent({
          provider: "claude",
          cwd: leadWs.directory,
          workspaceId: leadWs.workspaceId,
          labels: { "paseo.role": "assistant" },
        });
        const manager = book.daemon.agentManager;
        const testTokens = Reflect.get(manager, "mcpTokenRegistry") as {
          issue(id: string): string;
        };
        const token = manager.getAgentMcpToken(lead.id) ?? testTokens.issue(lead.id);
        await mcp.connect(
          new StreamableHTTPClientTransport(
            new URL(`http://${address(book.port)}/mcp/agents?callerAgentId=${lead.id}`),
            { requestInit: { headers: { Authorization: "Bearer " + token } } },
          ),
        );
        const digest = (s: string) => createHash("sha256").update(s).digest("hex");
        const query = {
          relativePath: "file.ts",
          expectedSha256: digest(original),
          before: "한글",
          after: "폰",
        };
        const call = (q = query, scope = fixture, alternate?: string) =>
          mcp.callTool({
            name: "edit_delegated_workspace_file",
            arguments: {
              ...(alternate || route === "remote" ? { serverId: alternate ?? serverId } : {}),
              projectId: scope.projectId,
              workspaceId: scope.workspaceId,
              query: q,
            },
          });
        expect((await call()).isError).toBe(true);
        const workspaceTitle = "수정과 테스트";
        if (taskBundle) await target.setWorkspaceTitle(fixture.workspaceId, workspaceTitle);
        const hostLabel = route === "remote" ? "Mac mini" : "이 호스트";
        const command = taskBundle
          ? `이 리드에게 "${hostLabel}"의 "EditFixture" 프로젝트 안의 "${workspaceTitle}" 파일 작업과 등록된 "test" 실행을 맡겨줘.`
          : `Paseo target: ${serverId} ${fixture.projectId} ${fixture.workspaceId} edit\n\nfile.ts 한글 표시를 폰으로 고쳐줘.`;
        const scoped = {
          ...(route === "remote" ? { serverId } : {}),
          projectId: fixture.projectId,
          workspaceId: fixture.workspaceId,
        };
        const inspect = () =>
          mcp.callTool({
            name: "inspect_workspace_files",
            arguments: { ...scoped, query: { kind: "read", relativePath: "file.ts" } },
          });
        if (route === "remote" && !taskBundle) {
          const file = (action: string, path: string, extra = {}, expectedSha256?: string) =>
            mcp.callTool({
              name: "run_reviewed_workspace_command",
              arguments: { ...scoped, fileAction: { action, path, ...extra }, expectedSha256 },
            });
          const ok = async (reply: ReturnType<typeof file>) => {
            const result = await reply;
            expect(result.isError, JSON.stringify(result)).not.toBe(true);
            return result.structuredContent;
          };
          const remote = await target.createAgent({
            provider: "claude", cwd: fixture.directory, workspaceId: fixture.workspaceId,
            labels: { "paseo.role": "assistant" },
          });
          const other = await target.createAgent({
            provider: "claude", cwd: fixture.directory, workspaceId: fixture.workspaceId,
            labels: { "paseo.role": "assistant" },
          });
          const role = (workRole: object) => ok(mcp.callTool({
            name: "update_agent", arguments: { serverId, agentId: remote.id, workRole },
          }));
          const localParent = await source.createAgent({
            provider: "claude", cwd: leadWs.directory, workspaceId: leadWs.workspaceId,
            labels: { "paseo.role": "assistant" },
          });
          await source.updateAgent(lead.id, { workRole: { kind: "worker", parentAgentId: localParent.id } });
          await role({ kind: "worker", parentAgentId: other.id });
          expect((await target.fetchAgent(remote.id))?.agent.labels?.["paseo.parent-agent-id"]).toBe(other.id);
          await role({ kind: "lead" });
          expect((await target.fetchAgent(remote.id))?.agent.labels?.["paseo.role"]).toBe("assistant");
          await ok(mcp.callTool({
            name: "send_agent_prompt",
            arguments: { serverId, agentId: remote.id, prompt: "Report project status.", notifyOnFinish: false },
          }));
          await expect(target.waitForFinish(remote.id, 7000)).resolves.toMatchObject({ status: "idle" });
          const path = "shared.ts";
          const create = () => file("create", path, { text: original });
          const shell = (command: string, overrides = {}) => mcp.callTool({
            name: "run_reviewed_workspace_command",
            arguments: { ...scoped, command, ...overrides },
          });
          expect((await shell("pwd")).isError).toBe(true);
          expect((await create()).isError).toBe(true);
          await target.patchDaemonConfig({ projectWorkerDelegation: { [fixture.projectId]: true } });
          expect(await ok(shell("mkdir -p build/cache && printf once >> build/cache/log && cat build/cache/log")))
            .toMatchObject({ exitCode: 0, output: "once", boundary: "workspace" });
          expect(await readFile(exact(fixture.directory, "build/cache/log"), "utf8")).toBe("once");
          await expect(readFile(exact(leadWs.directory, "build/cache/log"))).rejects.toMatchObject({ code: "ENOENT" });
          expect((await shell("pwd", { projectId: sibling.projectId })).isError).toBe(true);
          expect((await shell("pwd", { workspaceId: sibling.workspaceId })).isError).toBe(true);
          expect((await shell("pwd", { serverId: "wrong-host" })).isError).toBe(true);
          expect(await ok(shell("printf outside > ../SiblingFixture/other"))).toMatchObject({ exitCode: expect.any(Number) });
          await expect(readFile(exact(sibling.directory, "other"))).rejects.toMatchObject({ code: "ENOENT" });
          expect((await file("deleteDirectory", ".", { recursive: true })).isError).toBe(true);
          expect((await file("deleteDirectory", "../SiblingFixture", { recursive: true })).isError).toBe(true);
          expect(await ok(file("deleteDirectory", "build"))).not.toMatchObject({ exitCode: 0 });
          expect(await readFile(exact(fixture.directory, "build/cache/log"), "utf8")).toBe("once");
          await ok(create());
          expect((await create()).isError).toBe(true);
          expect(await ok(file("list", "."))).toMatchObject({ result: { kind: "list" } });
          expect(await ok(file("read", path))).toMatchObject({ result: { text: original, sha256: digest(original) } });
          await source.updateAgent(lead.id, { workRole: { kind: "lead" } });
          expect(await ok(shell("cat build/cache/log"))).toMatchObject({ exitCode: 0, output: "once" });
          expect(await ok(file("deleteDirectory", "build", { recursive: true }))).toMatchObject({ exitCode: 0 });
          await expect(readFile(exact(fixture.directory, "build/cache/log"))).rejects.toMatchObject({ code: "ENOENT" });
          await ok(file("replace", path, { text: updated }, digest(original)));
          const stale = await file("delete", path, {}, digest(original));
          expect(stale.isError).toBe(true);
          expect(JSON.stringify(stale.content)).toContain("Read the current version");
          expect(await readFile(exact(fixture.directory, path), "utf8")).toBe(updated);
          await ok(file("copy", path, { destination: "copy.ts" }, digest(updated)));
          expect(await readFile(exact(fixture.directory, "copy.ts"), "utf8")).toBe(updated);
          expect((await file("delete", "link.ts", {}, digest(original))).isError).toBe(true);
          await ok(file("delete", "copy.ts", {}, digest(updated)));
          await expect(readFile(exact(fixture.directory, "copy.ts"))).rejects.toMatchObject({ code: "ENOENT" });
          const running = shell("printf started > started && sleep 3 && printf late > after-revoke");
          await expect.poll(() => readFile(exact(fixture.directory, "started"), "utf8").catch(() => "")).toBe("started");
          await target.patchDaemonConfig({ projectWorkerDelegation: { [fixture.projectId]: false } });
          expect((await running).isError).toBe(true);
          expect((await shell("pwd")).isError).toBe(true);
          await expect(readFile(exact(fixture.directory, "after-revoke"))).rejects.toMatchObject({ code: "ENOENT" });
          expect((await file("delete", path, {}, digest(updated))).isError).toBe(true);
          expect(await readFile(exact(fixture.directory, path), "utf8")).toBe(updated);
        }
        const start = (scriptName: string) =>
          mcp.callTool({
            name: "start_delegated_workspace_script",
            arguments: { ...scoped, scriptName },
          });
        // "권한을" is accepted; only the verified owner chat may mint the exact grant.
        await expect(source.sendAgentMessage(lead.id, command)).rejects.toThrow("소유자");
        if (taskBundle) {
          await expect(bookOwner.sendAgentMessage(lead.id, command)).rejects.toThrow();
          if (route === "remote") {
            expect((await inspect()).structuredContent).toMatchObject({ result: { text: original } });
          } else {
            expect((await inspect()).isError).toBe(true);
          }
          expect((await call()).isError).toBe(true);
          expect((await start("test")).isError).toBe(true);
          await writeFile(
            join(fixture.directory, "paseo.json"),
            JSON.stringify({
              scripts: {
                test: { type: "script", command: "printf done > task-result.txt" },
                other: { type: "script", command: "printf wrong > unwanted.txt" },
              },
            }),
          );
        }
        await bookOwner.sendAgentMessage(lead.id, command);
        if (taskBundle) {
          expect((await inspect()).structuredContent).toMatchObject({
            result: { kind: "read", text: original, sha256: digest(original) },
          });
          expect((await start("other")).isError).toBe(true);
          if (route === "remote")
            expect(
              exchange.mock.calls.filter(([, , op]) => op.kind === "issue-workspace-task"),
            ).toHaveLength(2);
        }
        expect((await call(query, sibling)).isError).toBe(true);
        expect((await call(query, fixture, "wrong-host")).isError).toBe(true);
        expect((await call({ ...query, expectedSha256: digest("stale") })).isError).toBe(true);
        for (const relativePath of [
          ".env",
          "hard.ts",
          "link.ts",
          "../SiblingFixture/file.ts",
          "escapeFolder/file.ts",
          "missing.ts",
        ])
          expect((await call({ ...query, relativePath })).isError).toBe(true);
        expect(
          (
            await call({
              ...query,
              relativePath: "ambiguous.ts",
              expectedSha256: digest(original.repeat(2)),
            })
          ).isError,
        ).toBe(true);
        expect(await readFile(exact(fixture.directory), "utf8")).toBe(original);
        // The same authenticated local session retains its exact grant, not
        // access to a sibling workspace or a stale version of the file.
        if (route === "local") {
          await manager.setLabels(lead.id, { "paseo.role": "worker" });
          expect((await call(query, sibling)).isError).toBe(true);
          expect((await call({ ...query, expectedSha256: digest("stale") })).isError).toBe(true);
        }
        const result = await call();
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          serverId,
          workspaceId: fixture.workspaceId,
          result: { relativePath: "file.ts", sha256: digest(updated), replacements: 1 },
        });
        expect(await readFile(exact(fixture.directory), "utf8")).toBe(updated);
        expect(await readFile(exact(sibling.directory), "utf8")).toBe(original);
        if (route === "local") await manager.setLabels(lead.id, { "paseo.role": "assistant" });
        if (taskBundle) {
          const taskResult = await start("test");
          expect(taskResult.isError, JSON.stringify(taskResult)).not.toBe(true);
          await expect
            .poll(() => readTaskResult(fixture.directory), { timeout: 10_000 })
            .toBe("done");
        }
        if (route === "remote") {
          if (!grantId) throw Error("Missing actual destination grant");
          await targetOwner.manageDelegatedOperation({ kind: "revoke", grantId });
        } else {
          expect(exchange).not.toHaveBeenCalled();
        }
        expect((await call()).isError).toBe(true);
        if (route === "remote") {
          expect(
            (await call({ ...query, expectedSha256: digest(updated), before: "폰", after: "번경" }))
              .isError,
          ).toBe(true);
          expect(await readFile(exact(fixture.directory), "utf8")).toBe(updated);
        }
      } finally {
        exchange.mockReset();
        await Promise.allSettled([
          mcp.close(),
          source.close(),
          target.close(),
          api.dispose(),
          bookOwner.close(),
          targetOwner.close(),
        ]);
        if (targetDaemon !== book) await targetDaemon.close();
        await book.close();
      }
    },
  );

  test("the native helper re-checks after staging and does not replace concurrent edits", async () => {
    const root = await mkdtemp(join(scratch, "concurrent-"));
    const file = join(root, "main.ts");
    await writeFile(file, "first\n");
    const { lstat, realpath } = await import("node:fs/promises");
    const { dev, ino } = await lstat(root);
    const input = {
      root: await realpath(root),
      rootDev: String(dev),
      rootIno: String(ino),
      parts: ["main.ts"],
      expectedSha256: createHash("sha256").update("first\n").digest("hex"),
      before: "first",
      after: "second",
    };
    await expect(
      nativeWorkspaceFileEditor(native.executable)(
        input,
        async () => {
          await writeFile(file, "external\n");
        },
        AbortSignal.timeout(5000),
      ),
    ).rejects.toThrow(/changed/);
    expect(await readFile(file, "utf8")).toBe("external\n");
  });
});
