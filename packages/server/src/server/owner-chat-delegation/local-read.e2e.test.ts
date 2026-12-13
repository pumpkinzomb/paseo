import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHostClient } from "@getpaseo/client/node";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test, vi } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const { unexpectedExchange } = vi.hoisted(() => ({ unexpectedExchange: vi.fn() }));
vi.mock("./native-ssh.js", () => ({ exchangeOwnerDelegation: unexpectedExchange }));

test(
  "a trusted Lead reads another local Lead workspace only after an exact owner chat grant",
  { timeout: 60_000 },
  async () => {
    const host = await createTestPaseoDaemon();
    const address = `127.0.0.1:${host.port}`;
    const source = createHostClient(address, { clientId: "local-files-unverified" });
    const owner = new DaemonClient({
      url: `ws://${address}/ws`,
      clientId: "local-files-authenticated-owner",
      localCredential: async () =>
        (await readFile(join(host.paseoHome, "local-credential"), "utf8")).trim(),
    });
    const mcpClients: Client[] = [];
    const openMcp = async (id: string) => {
      const client = new Client({ name: "local-files-fixture", version: "1" });
      mcpClients.push(client);
      // Use the test daemon's current per-agent token registry. Production
      // issues this token only while preparing the interactive agent runtime.
      const manager = host.daemon.agentManager;
      const testTokens = Reflect.get(manager, "mcpTokenRegistry") as {
        issue(id: string): string;
      };
      const sign = (agentId: string) =>
        manager.getAgentMcpToken(agentId) ?? testTokens.issue(agentId);
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://${address}/mcp/agents?callerAgentId=${id}`),
          { requestInit: { headers: { Authorization: "Bearer " + sign(id) } } },
        ),
      );
      return client;
    };
    try {
      await Promise.all([source.connect(), owner.connect()]);
      const names = ["Management", "TargetLocalProject", "OtherLocalProject"];
      const registered = await Promise.all(
        names.map(async (name) => {
          const directory = join(host.workDir, name);
          await mkdir(directory);
          await writeFile(join(directory, "main.ts"), `export const name = "${name}";\n`);
          const workspace = (
            await source.createWorkspace({ source: { kind: "directory", path: directory } })
          ).workspace!;
          const detail = (await source.findWorkspace(workspace.id))!;
          return { workspaceId: workspace.id, projectId: detail.projectId, directory, name };
        }),
      );
      const [management, target, other] = registered;
      if (!(management && target && other)) throw Error("Missing fixture");
      const createLead = (workspace: typeof management) =>
        source.createAgent({
          provider: "claude",
          cwd: workspace.directory,
          workspaceId: workspace.workspaceId,
          labels: { "paseo.role": "assistant" },
        });
      const [lead, anotherLead] = await Promise.all([createLead(management), createLead(target)]);
      const client = await openMcp(lead.id);
      const call = (
        ws = target,
        query: Record<string, string> = { kind: "read", relativePath: "main.ts" },
        serverId?: string,
      ) =>
        client.callTool({
          name: "inspect_workspace_files",
          arguments: {
            projectId: ws.projectId,
            workspaceId: ws.workspaceId,
            query,
            ...(serverId ? { serverId } : {}),
          },
        });
      expect((await call()).isError).toBe(true);
      const instruction = `이 리드에게 "이 호스트"의 "${target.name}" 프로젝트 안의 "${target.workspaceId}" 파일 읽기를 맡겨줘.`;
      await expect(source.sendAgentMessage(lead.id, instruction)).rejects.toThrow("소유자");
      await owner.sendAgentMessage(lead.id, instruction, { sourceAgentId: anotherLead.id });
      expect((await call()).isError).toBe(true);
      const messageId = "f6c5a60b-4d59-44de-9674-08518c38e6e9";
      await owner.sendAgentMessage(lead.id, instruction, { messageId });
      await owner.sendAgentMessage(lead.id, instruction, { messageId });
      const read = await call();
      expect(read.isError, JSON.stringify(read)).not.toBe(true);
      expect(read.structuredContent).toMatchObject({
        serverId: source.getLastServerInfoMessage()!.serverId,
        projectId: target.projectId,
        workspaceId: target.workspaceId,
        result: { kind: "read", text: 'export const name = "TargetLocalProject";\n' },
      });
      expect((await call(target, { kind: "list" })).structuredContent).toMatchObject({
        result: { entries: [{ name: "main.ts", kind: "file" }] },
      });
      expect((await call(other)).isError).toBe(true);
      expect((await call(target, undefined, "wrong-destination")).isError).toBe(true);
      const anotherMcp = await openMcp(anotherLead.id);
      expect(
        (
          await anotherMcp.callTool({
            name: "inspect_workspace_files",
            arguments: {
              projectId: target.projectId,
              workspaceId: target.workspaceId,
              query: { kind: "list" },
            },
          })
        ).isError,
      ).toBe(true);
      const start = () =>
        client.callTool({
          name: "start_delegated_workspace_script",
          arguments: {
            projectId: target.projectId,
            workspaceId: target.workspaceId,
            scriptName: "probe",
          },
        });
      expect((await start()).isError).toBe(true);
      await writeFile(
        join(target.directory, "paseo.json"),
        JSON.stringify({
          scripts: { probe: { type: "script", command: "printf local > approved-run.txt" } },
        }),
      );
      await owner.sendAgentMessage(
        lead.id,
        `이 리드에게 "이 호스트"의 "${target.name}" 프로젝트 안의 "${target.workspaceId}"에 등록된 "probe" 실행을 맡겨줘.`,
        { messageId: "f6c5a60b-4d59-44de-9674-08518c38e6e8" },
      );
      const started = await start();
      expect(started.isError, JSON.stringify(started)).not.toBe(true);
      await expect
        .poll(
          () => readFile(join(target.directory, "approved-run.txt"), "utf8").catch(() => null),
          { timeout: 10_000 },
        )
        .toBe("local");
      expect(unexpectedExchange).not.toHaveBeenCalled();
    } finally {
      await Promise.allSettled(mcpClients.map((client) => client.close()));
      await Promise.allSettled([source.close(), owner.close()]);
      await host.close();
    }
  },
);
