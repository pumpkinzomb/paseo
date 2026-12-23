import { DaemonClient as SharedClient } from "@getpaseo/client/internal/daemon-client";
import { createHash } from "node:crypto";
import { link, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { expect, test, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createPaseoApi } from "@getpaseo/client";
import { ConnectedHosts } from "../connected-hosts/index.js";
import { OwnerDelegatedOperationControl } from "../agent/owner-delegated-operation-control.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { grantConnectedOwnerChat } from "./connected.js";

const { endpoint } = vi.hoisted(() => ({ endpoint: vi.fn() }));
vi.mock("./native-ssh.js", () => ({ exchangeOwnerDelegation: endpoint }));

test(
  "one Korean chat instruction admits custody for the exact remote agent without CLI input",
  { timeout: 45_000 },
  async () => {
    const remote = await createTestPaseoDaemon();
    const admin = new DaemonClient({
      url: `ws://127.0.0.1:${remote.port}/ws`,
      clientId: "chat-fixture-verified-owner",
      socketPath: remote.ownerEndpoint,
    });
    const cb = createHostClient(`127.0.0.1:${remote.port}`, { clientId: "chat-fixture-client" });
    const localHosts = new ConnectedHosts({
      home: join(remote.workDir, "chat-hosts"),
      self: {
        serverId: "book",
        label: "맥북",
      },
    });
    const leadId = "11111111-1111-4111-8111-111111111111";
    const control = new OwnerDelegatedOperationControl<() => boolean, string>({
      serverId: "book",
      verifiedOwner: (owner) => owner(),
      boundAgentId: (id) => id,
      registeredTarget: async () => false,
      registeredLead: async (id) => id === leadId,
    });
    try {
      await Promise.all([cb.connect(), admin.connect()]);
      const serverId = cb.getLastServerInfoMessage()!.serverId;
      await localHosts.add(
        { connection: `127.0.0.1:${remote.port}`, expectedServerId: serverId, label: "Mac mini" },
        { sourceId: "test-owner", manageSources: true },
      );
      await expect
        .poll(async () => (await localHosts.list()).hosts[0]?.status, { timeout: 10000 })
        .toBe("online");
      const directory = join(remote.workDir, "Trader");
      await mkdir(directory);
      const { workspace } = await cb.createWorkspace({
        source: { kind: "directory", path: directory },
      });
      if (!workspace) throw Error("No registered fixture");
      const agent = await cb.createAgent({
        provider: "claude",
        cwd: directory,
        workspaceId: workspace.id,
        title: "Trader · 한결 (CEO)",
      });
      const fixture: Parameters<typeof grantConnectedOwnerChat>[0] = {
        hosts: localHosts,
        control,
        origin: { serverId: "book", agentId: leadId, trustedOwnerCurrent: () => true },
        message: {
          text: "맥미니에서 Trader 프로젝트의 한결 모델 변경을 이 리드한테 맡겨줘",
          messageId: "one",
          containsFiles: false,
        },
        signal: AbortSignal.timeout(10_000),
        // The real remote owner RPC runs on loopback in the fixture instead of an SSH login.
        exchange: async (_hosts, actualServerId, operation, owner) => {
          expect(actualServerId).toBe(serverId);
          expect(owner()).toBe(true);
          const result = await admin.manageDelegatedOperation(operation);
          if (result.error || !result.result)
            throw Error("The test remote owner did not authorize");
          return result.result;
        },
      };
      const output = await grantConnectedOwnerChat(fixture);
      expect(output?.expiresAt).toBeGreaterThan(Date.now());
      expect(Object.keys(output ?? {})).toEqual(["expiresAt"]);
      const projectId = (await cb.findWorkspace(workspace.id))!.projectId;
      await control.runForBoundAgent(
        leadId,
        {
          action: "agent.model.update",
          target: {
            destinationServerId: serverId,
            projectId,
            workspaceId: workspace.id,
            agentId: agent.id,
          },
        },
        async (_private, scope) => expect(scope.subject.originAgentId).toBe(leadId),
      );
      await cb.createAgent({
        provider: "claude",
        cwd: directory,
        workspaceId: workspace.id,
        title: "Trader · 한결 (CEO)",
      });
      await expect(
        grantConnectedOwnerChat({ ...fixture, message: { ...fixture.message, messageId: "two" } }),
      ).rejects.toThrow("한 개로 확인되지");
    } finally {
      await Promise.allSettled([cb.close(), admin.close(), localHosts.close()]);
      await remote.close();
    }
  },
);

test(
  "the normal chat-send endpoint authorizes only the app's verified owner",
  { timeout: 45_000 },
  async () => {
    const [book, mini] = await Promise.all([createTestPaseoDaemon(), createTestPaseoDaemon()]);
    const host = (port: number) => `127.0.0.1:${port}`;
    const unverifiedBook = createHostClient(host(book.port), { clientId: "chat-unverified" });
    const unverifiedMini = createHostClient(host(mini.port), { clientId: "chat-mini-probe" });
    const owner = (daemon: typeof book, clientId: string) =>
      new DaemonClient({
        url: `ws://${host(daemon.port)}/ws`,
        clientId,
        socketPath: daemon.ownerEndpoint,
      });
    const bookOwner = owner(book, "chat-native-owner-book");
    const miniOwner = owner(mini, "chat-native-owner-mini");
    const api = createPaseoApi(unverifiedBook);
    try {
      await Promise.all([
        bookOwner.connect(),
        miniOwner.connect(),
        unverifiedBook.connect(),
        unverifiedMini.connect(),
      ]);
      const remote = unverifiedMini.getLastServerInfoMessage()!.serverId;
      await api.hosts.add({
        connection: host(mini.port),
        expectedServerId: remote,
        label: "Mac mini",
      });
      await expect
        .poll(async () => (await api.hosts.list()).hosts[0]?.status, { timeout: 10000 })
        .toBe("online");
      const leadDir = join(book.workDir, "Management");
      const taskDir = join(mini.workDir, "Trader");
      await Promise.all([mkdir(leadDir), mkdir(taskDir)]);
      const ws = (
        await unverifiedBook.createWorkspace({ source: { kind: "directory", path: leadDir } })
      ).workspace!;
      const remoteWs = (
        await unverifiedMini.createWorkspace({ source: { kind: "directory", path: taskDir } })
      ).workspace!;
      const lead = await unverifiedBook.createAgent({
        provider: "claude",
        cwd: leadDir,
        workspaceId: ws.id,
        title: "정리 리드",
        labels: { "paseo.role": "assistant" },
      });
      const target = await unverifiedMini.createAgent({
        provider: "claude",
        cwd: taskDir,
        workspaceId: remoteWs.id,
        title: "Trader · 한결 (CEO)",
      });
      endpoint.mockImplementation(async (_hosts, dest, operation, authorize) => {
        expect(dest).toBe(remote);
        expect(authorize()).toBe(true);
        const result = await miniOwner.manageDelegatedOperation(operation);
        if (result.error || !result.result) throw Error(result.error ?? "No grant");
        return result.result;
      });
      const instruction = "맥미니에서 Trader 프로젝트의 한결 모델 변경을 이 리드한테 맡겨줘";
      await expect(unverifiedBook.sendAgentMessage(lead.id, instruction)).rejects.toThrow("소유자");
      expect(endpoint).not.toHaveBeenCalled();
      const messageId = "33333333-3333-4333-8333-333333333333";
      await bookOwner.sendAgentMessage(lead.id, instruction, { messageId });
      await bookOwner.sendAgentMessage(lead.id, instruction, { messageId });
      expect(endpoint).toHaveBeenCalledTimes(1);
      expect(endpoint.mock.calls[0]?.[2]).toMatchObject({
        scope: {
          subject: { originAgentId: lead.id },
          target: { agentId: target.id, destinationServerId: remote },
          action: "agent.model.update",
        },
      });
      const answer = JSON.stringify(
        (await bookOwner.fetchAgentTimeline(lead.id, { limit: 20 })).entries,
      );
      expect(answer).toContain("1시간 위임했어");
      expect(answer).not.toContain("credential");
      expect((await unverifiedMini.fetchAgent(target.id))?.agent.provider).toBe("claude");
    } finally {
      endpoint.mockReset();
      await Promise.allSettled([
        bookOwner.close(),
        miniOwner.close(),
        unverifiedBook.close(),
        unverifiedMini.close(),
        api.dispose(),
      ]);
      await Promise.allSettled([book.close(), mini.close()]);
    }
  },
);

test(
  "agents read by protected route permission regardless of role and retain legacy grant support",
  { timeout: 90_000 },
  async (t) => {
    const [book, mini] = await Promise.all([createTestPaseoDaemon(), createTestPaseoDaemon()]);
    const host = (port: number) => `127.0.0.1:${port}`;
    const source = createHostClient(host(book.port), { clientId: "files-book" });
    const destination = createHostClient(host(mini.port), { clientId: "files-mini" });
    const denied = createHostClient(host(mini.port), {
      clientId: "files-no-workspace-permission",
      sessionPermissions: ["daemon.read"],
    });
    const owner = (daemon: typeof book, clientId: string) =>
      new DaemonClient({
        url: `ws://${host(daemon.port)}/ws`,
        clientId,
        socketPath: daemon.ownerEndpoint,
      });
    const bookOwner = owner(book, "files-native-book");
    const miniOwner = owner(mini, "files-native-mini");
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
          new URL(`http://${host(book.port)}/_internal/mcp/agents`),
          bound ? { requestInit: { headers: { Authorization: "Bearer " + sign(id) } } } : {},
        ),
      );
      return client;
    };
    try {
      await Promise.all([
        source.connect(),
        destination.connect(),
        denied.connect(),
        bookOwner.connect(),
        miniOwner.connect(),
      ]);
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
      const otherRepo = join(mini.workDir, "OtherFixture");
      await Promise.all([
        mkdir(leadDir),
        mkdir(join(repo, "src"), { recursive: true }),
        mkdir(otherRepo),
      ]);
      const expected = "export const 인사 = 'hello';\n";
      await writeFile(join(repo, "src", "test.ts"), expected);
      await writeFile(join(repo, ".env"), "do not disclose");
      await writeFile(join(repo, "secret.key"), "do not disclose");
      await writeFile(join(repo, "binary.bin"), Buffer.from([0, 255, 13]));
      await writeFile(join(repo, "large.ts"), "x".repeat(256 * 1024 + 1));
      await writeFile(join(otherRepo, "outside.txt"), "never disclose");
      await symlink(otherRepo, join(repo, "outside"));
      await symlink(join(otherRepo, "outside.txt"), join(repo, "outside.txt"));
      await link(join(otherRepo, "outside.txt"), join(repo, "hard-link.txt"));
      const local = (await source.createWorkspace({ source: { kind: "directory", path: leadDir } }))
        .workspace!;
      const remote = (
        await destination.createWorkspace({ source: { kind: "directory", path: repo } })
      ).workspace!;
      const other = (
        await destination.createWorkspace({ source: { kind: "directory", path: otherRepo } })
      ).workspace!;
      const target = (await destination.findWorkspace(remote.id))!;
      const otherTarget = (await destination.findWorkspace(other.id))!;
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
      const call = (client: Client, query: Record<string, string | number>, overrides = {}) =>
        client.callTool({
          name: "inspect_workspace_files",
          arguments: { ...ids, query, ...overrides },
        });
      const read = { kind: "read", relativePath: "src/test.ts" };
      for (const client of [bound, workerMcp]) {
        const initial = await call(client, read);
        expect(initial.structuredContent, JSON.stringify(initial)).toMatchObject({
          ...ids,
          result: { text: expected },
        });
        expect(
          (
            await call(
              client,
              { kind: "list" },
              {
                projectId: otherTarget.projectId,
                workspaceId: other.id,
              },
            )
          ).isError,
        ).not.toBe(true);
      }
      const subordinate = await destination.createAgent({
        provider: "claude",
        model: "sonnet",
        cwd: repo,
        workspaceId: remote.id,
        title: "Existing destination Lead",
        labels: { "paseo.role": "assistant" },
      });
      const linkUpdates = { projectLeadId: subordinate.id, serverId, linked: true };
      await bookOwner.updateAgent(lead.id, { projectLeadLink: linkUpdates });
      const linked = await call(bound, read);
      expect(linked.isError, JSON.stringify(linked)).not.toBe(true);
      expect(linked.structuredContent).toMatchObject({ ...ids, result: { text: expected } });
      expect((await call(bound, { kind: "list" })).isError).not.toBe(true);
      expect((await call(workerMcp, read)).isError).not.toBe(true);
      expect((await call(bound, read, { projectId: otherTarget.projectId })).isError).toBe(true);
      expect(
        (await call(bound, read, { projectId: otherTarget.projectId, workspaceId: other.id }))
          .isError,
      ).toBe(true);
      for (const relativePath of [".env", "secret.key"]) {
        const explicit = { kind: "read" as const, relativePath };
        expect((await call(bound, explicit)).structuredContent).toMatchObject({
          result: { text: "do not disclose" },
        });
        expect((await call(workerMcp, explicit)).isError).toBe(true);
      }
      expect((await call(bound, { kind: "read", relativePath: "outside.txt" })).isError).toBe(true);
      const directRead = {
        projectId: target.projectId,
        workspaceId: remote.id,
        leadId: subordinate.id,
        query: { kind: "read" as const, relativePath: "src/test.ts", startLine: 1 },
      };
      await expect(denied.inspectLinkedWorkspaceFiles(directRead)).rejects.toThrow();
      await expect(miniOwner.inspectLinkedWorkspaceFiles(directRead)).rejects.toThrow();
      expect(endpoint).not.toHaveBeenCalled();
      await bookOwner.updateAgent(lead.id, { projectLeadLink: { ...linkUpdates, linked: false } });
      expect((await call(bound, read)).isError).not.toBe(true);
      await expect(
        denied.inspectLinkedWorkspaceFiles({ ...directRead, leadId: undefined }),
      ).rejects.toThrow();
      // Simulate the legacy host for the exact-grant and revocation checks below.
      const info = SharedClient.prototype.getLastServerInfoMessage;
      const legacy = vi
        .spyOn(SharedClient.prototype, "getLastServerInfoMessage")
        .mockImplementation(function (this: SharedClient) {
          const value = info.call(this);
          return value?.serverId === serverId
            ? { ...value, features: { ...value.features, roleIndependentWorkspaceRead: false } }
            : value;
        });
      t.onTestFinished(() => {
        legacy.mockRestore();
      });
      expect((await call(bound, read)).isError).toBe(true);

      let captured: Awaited<ReturnType<typeof miniOwner.manageDelegatedOperation>>["result"];
      endpoint.mockImplementation(async (_hosts, dest, operation, authorize) => {
        expect(dest).toBe(serverId);
        expect(authorize()).toBe(true);
        const result = await miniOwner.manageDelegatedOperation(operation);
        if (result.error || !result.result) throw Error(result.error ?? "No grant");
        captured = result.result;
        return result.result;
      });
      const instruction = "맥미니의 FileFixture 파일 읽어봐";
      await expect(source.sendAgentMessage(lead.id, instruction)).rejects.toThrow("소유자");
      await bookOwner.sendAgentMessage(lead.id, instruction, { sourceAgentId: worker.id });
      expect((await call(bound, read)).isError).toBe(true);
      expect(endpoint).not.toHaveBeenCalled();
      const messageId = "33333333-3333-4333-8333-333333333333";
      await bookOwner.sendAgentMessage(lead.id, instruction, { messageId });
      await bookOwner.sendAgentMessage(lead.id, instruction, { messageId });
      expect(endpoint).toHaveBeenCalledTimes(1);
      const grant = captured!;
      if (!grant || !("credential" in grant)) throw Error("Expected exact read grant");
      expect(grant.grant.scope).toMatchObject({
        subject: { originAgentId: lead.id },
        target: {
          destinationServerId: serverId,
          projectId: target.projectId,
          workspaceId: remote.id,
        },
        action: "workspace.files.read",
      });
      const root = await call(bound, { kind: "list" });
      expect(root.isError, JSON.stringify(root)).not.toBe(true);
      expect(root.structuredContent).toMatchObject({
        ...ids,
        result: {
          kind: "list",
          relativePath: "",
          nextOffset: null,
          entries: [
            { name: "binary.bin", kind: "file" },
            { name: "large.ts", kind: "file" },
            { name: "src", kind: "directory" },
          ],
        },
      });
      expect(
        (await call(bound, { kind: "list", relativePath: "src" })).structuredContent,
      ).toMatchObject({
        result: { entries: [{ name: "test.ts", kind: "file" }] },
      });
      const data = await call(bound, read);
      expect(data.isError, JSON.stringify(data)).not.toBe(true);
      expect(data.structuredContent).toMatchObject({
        ...ids,
        result: {
          ...read,
          text: expected,
          startLine: 1,
          sha256: createHash("sha256").update(expected).digest("hex"),
        },
      });
      expect(JSON.stringify(data)).not.toContain(grant.credential);
      expect((await call(workerMcp, read)).isError).toBe(true);
      expect(
        (await call(bound, read, { workspaceId: other.id, projectId: otherTarget.projectId }))
          .isError,
      ).toBe(true);
      expect((await call(bound, read, { serverId: "unknown-host" })).isError).toBe(true);
      for (const relativePath of [
        "../OtherFixture/outside.txt",
        "/etc/passwd",
        "src/../src/test.ts",
        ".env",
        "secret.key",
        "outside/outside.txt",
        "outside.txt",
        "hard-link.txt",
        "binary.bin",
        "large.ts",
      ]) {
        expect((await call(bound, { kind: "read", relativePath })).isError, relativePath).toBe(
          true,
        );
      }
      await expect(
        denied.inspectDelegatedWorkspaceFiles({
          scope: grant.grant.scope,
          credential: grant.credential,
          query: { kind: "read", relativePath: read.relativePath, startLine: 1 },
        }),
      ).rejects.toMatchObject({ code: "access_denied" });
      const query = { kind: "read", relativePath: read.relativePath, startLine: 1 } as const;
      const scope = grant.grant.scope;
      const bookId = source.getLastServerInfoMessage()!.serverId;
      for (const mismatched of [
        { ...scope, subject: { ...scope.subject, originServerId: serverId } },
        { ...scope, subject: { ...scope.subject, originAgentId: worker.id } },
        { ...scope, target: { ...scope.target, destinationServerId: bookId } },
      ]) {
        await expect(
          miniOwner.inspectDelegatedWorkspaceFiles({
            scope: mismatched,
            credential: grant.credential,
            query,
          }),
        ).rejects.toThrow("current exact destination owner read grant");
      }
      await expect(
        bookOwner.inspectDelegatedWorkspaceFiles({
          scope,
          credential: grant.credential,
          query,
        }),
      ).rejects.toThrow("current exact destination owner read grant");
      const originalRepo = join(mini.workDir, "FileFixture-original");
      await rename(repo, originalRepo);
      await mkdir(join(repo, "src"), { recursive: true });
      await writeFile(join(repo, "src", "test.ts"), "different folder");
      const moved = await call(bound, read);
      expect(moved.isError).toBe(true);
      expect(JSON.stringify(moved)).not.toContain("different folder");
      await rename(repo, join(mini.workDir, "FileFixture-unapproved-replacement"));
      await rename(originalRepo, repo);
      expect(
        (await miniOwner.manageDelegatedOperation({ kind: "revoke", grantId: grant.grant.grantId }))
          .result,
      ).toEqual({ removed: true });
      expect((await call(bound, read)).isError).toBe(true);
      const start = (client: Client, scriptName = "review-probe", overrides = {}) =>
        client.callTool({
          name: "start_delegated_workspace_script",
          arguments: { ...ids, scriptName, ...overrides },
        });
      expect((await start(bound)).isError).toBe(true);
      const config = join(repo, "paseo.json");
      const approvedConfig = JSON.stringify({
        scripts: {
          "review-probe": { type: "script", command: "printf verified > delegated-probe.txt" },
          "other-probe": { type: "script", command: "printf wrong > delegated-other.txt" },
        },
      });
      await writeFile(config, approvedConfig);
      const scriptCommand = `이 리드에게 "맥미니"의 "FileFixture" 프로젝트 안의 "${remote.id}"에 등록된 "review-probe" 실행을 맡겨줘.`;
      await expect(source.sendAgentMessage(lead.id, scriptCommand)).rejects.toThrow("소유자");
      expect(endpoint).toHaveBeenCalledTimes(1);
      await bookOwner.sendAgentMessage(lead.id, scriptCommand, {
        messageId: "44444444-4444-4444-8444-444444444444",
      });
      expect(endpoint).toHaveBeenCalledTimes(2);
      const scriptGrant = captured!;
      if (!scriptGrant || !("credential" in scriptGrant))
        throw Error("Expected exact script grant");
      expect(scriptGrant.grant.scope).toMatchObject({
        target: { projectId: target.projectId, workspaceId: remote.id, scriptName: "review-probe" },
        action: "workspace.script.start",
      });
      expect((await call(bound, read)).isError).toBe(true);
      legacy.mockRestore();
      await book.daemon.agentManager.setLabels(lead.id, { "paseo.role": "worker" });
      expect((await start(bound, "other-probe")).isError).toBe(true);
      expect((await start(workerMcp)).isError).toBe(true);
      expect((await start(bound, "review-probe", { command: "not allowed" })).isError).toBe(true);
      await expect(
        denied.startDelegatedWorkspaceScript({
          scope: scriptGrant.grant.scope,
          credential: scriptGrant.credential,
        }),
      ).rejects.toMatchObject({ code: "access_denied" });
      await writeFile(config, approvedConfig.replace("printf verified", "printf changed"));
      const changed = await start(bound);
      expect(changed.isError).toBe(true);
      expect(JSON.stringify(changed)).toContain("script or its workspace changed");
      await expect(readFile(join(repo, "delegated-probe.txt"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
      await writeFile(config, approvedConfig);
      const started = await start(bound);
      expect(started.isError, JSON.stringify(started)).not.toBe(true);
      expect(started.structuredContent).toMatchObject({
        ...ids,
        script: { scriptName: "review-probe" },
      });
      await expect
        .poll(() => readFile(join(repo, "delegated-probe.txt"), "utf8").catch(() => null), {
          timeout: 10_000,
        })
        .toBe("verified");
      await expect(readFile(join(repo, "delegated-other.txt"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(
        (
          await miniOwner.manageDelegatedOperation({
            kind: "revoke",
            grantId: scriptGrant.grant.grantId,
          })
        ).result,
      ).toEqual({ removed: true });
      expect((await start(bound)).isError).toBe(true);
      expect(await readFile(join(repo, "src", "test.ts"), "utf8")).toBe(expected);
    } finally {
      endpoint.mockReset();
      await Promise.allSettled(mcpClients.map((client) => client.close()));
      await Promise.allSettled([
        source.close(),
        destination.close(),
        denied.close(),
        bookOwner.close(),
        miniOwner.close(),
        api.dispose(),
      ]);
      await Promise.allSettled([book.close(), mini.close()]);
    }
  },
);
