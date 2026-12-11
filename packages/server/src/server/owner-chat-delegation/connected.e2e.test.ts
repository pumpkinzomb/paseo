import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test, vi } from "vitest";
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
      localCredential: async () =>
        (await readFile(join(remote.paseoHome, "local-credential"), "utf8")).trim(),
    });
    const cb = createHostClient(`127.0.0.1:${remote.port}`, { clientId: "chat-fixture-client" });
    const localHosts = new ConnectedHosts(join(remote.staticDir, "chat-hosts"), {
      serverId: "book",
      label: "맥북",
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
      await expect.poll(async () => (await localHosts.list()).hosts[0]?.status).toBe("online");
      const directory = join(remote.staticDir, "Trader");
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
        localCredential: async () =>
          (await readFile(join(daemon.paseoHome, "local-credential"), "utf8")).trim(),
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
      await expect.poll(async () => (await api.hosts.list()).hosts[0]?.status).toBe("online");
      const leadDir = join(book.staticDir, "Management");
      const taskDir = join(mini.staticDir, "Trader");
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
