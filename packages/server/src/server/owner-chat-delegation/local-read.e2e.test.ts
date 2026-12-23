import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHostClient } from "@getpaseo/client/node";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { expect, test, vi } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const { unexpectedExchange } = vi.hoisted(() => ({ unexpectedExchange: vi.fn() }));
vi.mock("./native-ssh.js", () => ({ exchangeOwnerDelegation: unexpectedExchange }));

test(
  "a live Lead reads registered local workspaces and a worker retains only its exact grant",
  { timeout: 60_000 },
  async () => {
    const host = await createTestPaseoDaemon();
    const address = `127.0.0.1:${host.port}`;
    const source = createHostClient(address, { clientId: "local-files-unverified" });
    const owner = new DaemonClient({
      url: `ws://${address}/ws`,
      clientId: "local-files-authenticated-owner",
      socketPath: host.ownerEndpoint,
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
        new StreamableHTTPClientTransport(new URL(`http://${address}/_internal/mcp/agents`), {
          requestInit: { headers: { Authorization: "Bearer " + sign(id) } },
        }),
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
      await host.daemon.agentManager.appendTimelineItem(lead.id, {
        type: "assistant_message",
        text: "Conversation history retained through role changes",
      });
      const checkHistory = async (role: "assistant" | "worker") => {
        const snapshot = await source.fetchAgent(lead.id);
        expect(snapshot?.agent).toMatchObject({
          id: lead.id,
          workspaceId: management.workspaceId,
          labels: { "paseo.role": role },
        });
        const history = await source.fetchAgentTimeline(lead.id, { storedOnly: true });
        expect(history.entries).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              item: expect.objectContaining({
                text: "Conversation history retained through role changes",
              }),
            }),
          ]),
        );
      };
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
      expect((await call()).isError).not.toBe(true);
      const delegated = { projectId: target.projectId, workspaceId: target.workspaceId };
      const review = await client.callTool({
        name: "create_agent",
        arguments: {
          workspaceId: target.workspaceId,
          readWorkspace: delegated,
          provider: "claude/claude-opus-5-6",
          taskKind: "read-only",
          title: "Independent review",
          notifyOnFinish: true,
          initialPrompt: "Inspect main.ts.",
        },
      });
      expect(review.isError, JSON.stringify(review)).not.toBe(true);
      const reviewer = await openMcp((review.structuredContent as { agentId: string }).agentId);
      const inspect = (ws = target) =>
        reviewer.callTool({
          name: "inspect_workspace_files",
          arguments: {
            projectId: ws.projectId,
            workspaceId: ws.workspaceId,
            query: { kind: "read", relativePath: "main.ts" },
          },
        });
      expect((await inspect()).structuredContent).toMatchObject({
        result: { text: 'export const name = "TargetLocalProject";\n' },
      });
      expect((await inspect(other)).isError).toBe(true);
      const instruction = `이 리드에게 "이 호스트"의 "${target.name}" 프로젝트 안의 "${target.workspaceId}" 파일 읽기를 맡겨줘.`;
      await expect(source.sendAgentMessage(lead.id, instruction)).rejects.toThrow("소유자");
      await owner.sendAgentMessage(lead.id, instruction, { sourceAgentId: anotherLead.id });
      expect((await call()).isError).not.toBe(true);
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
      // Changing the role on the same session neither invalidates an exact
      // read grant nor creates a grant for another workspace.
      await checkHistory("assistant");
      const manager = host.daemon.agentManager;
      await expect(
        manager.setSessionCoordinationRole(lead.id, "worker", () => false),
      ).rejects.toThrow("Owner authorization");
      await expect(
        manager.setMetadata(lead.id, { "paseo.coordination-role": "worker" }),
      ).rejects.toThrow("Use owner controls");
      await expect(
        source.setAgentMetadata(lead.id, { "paseo.coordination-role": "worker" }),
      ).rejects.toThrow("Owner authorization");
      await expect(
        owner.setAgentMetadata(lead.id, { "paseo.coordination-role": "worker", other: "no" }),
      ).rejects.toThrow("separately");
      for (const designation of ["worker", "lead"] as const) {
        const updated = await owner.setAgentMetadata(lead.id, {
          "paseo.coordination-role": designation,
        });
        expect(updated["paseo.coordination-role"]).toBe(designation);
        expect(Boolean((await inspect()).isError)).toBe(designation === "worker");
        if (designation === "worker") {
          const reviewerId = (review.structuredContent as { agentId: string }).agentId;
          await owner.setAgentMetadata(reviewerId, { "paseo.coordination-role": "lead" });
          expect((await inspect()).structuredContent).toMatchObject({
            workspaceId: target.workspaceId,
          });
          await owner.setAgentMetadata(reviewerId, { "paseo.coordination-role": "worker" });
          expect((await inspect()).isError).toBe(true);
        }
        await checkHistory("assistant");
        expect((await call()).structuredContent).toEqual(read.structuredContent);
      }
      const child = await source.createAgent({
        provider: "claude",
        cwd: management.directory,
        workspaceId: management.workspaceId,
        labels: { "paseo.parent-agent-id": lead.id },
      });
      const visibleLeads = async () => {
        const response = await client.callTool({ name: "list_project_leads", arguments: {} });
        expect(response.isError, JSON.stringify(response)).not.toBe(true);
        return (response.structuredContent as { leads: { agentId: string }[] }).leads.map(
          (entry) => entry.agentId,
        );
      };
      expect(await visibleLeads()).not.toContain(child.id);
      await owner.setAgentMetadata(child.id, { "paseo.coordination-role": "lead" });
      expect(await visibleLeads()).toContain(child.id);
      // The new Lead stays the same agent and the tool uses ordinary delivery,
      // not an owner-linked work/approval grant.
      expect(await manager.listLinkedProjectLeads(lead.id)).toEqual([]);
      const sent = await client.callTool({
        name: "send_agent_prompt",
        arguments: {
          agentId: child.id,
          prompt: "Summarize the fixture.",
          notifyOnFinish: true,
          activeTurnBehavior: "queue",
        },
      });
      expect(sent.isError, JSON.stringify(sent)).not.toBe(true);
      await expect
        .poll(
          async () => {
            const timeline = await manager.getTimeline(lead.id);
            return timeline.filter(
              (item) =>
                item.type === "tool_call" &&
                item.name === "agent_finished" &&
                item.detail.type === "plain_text" &&
                item.detail.text.includes(child.id),
            ).length;
          },
          { timeout: 10_000 },
        )
        .toBe(1);
      const childMcp = await openMcp(child.id);
      const demoted = await childMcp.callTool({
        name: "set_session_coordination_role",
        arguments: { role: "worker" },
      });
      expect(demoted.isError, JSON.stringify(demoted)).not.toBe(true);
      expect(demoted.structuredContent).toEqual({ agentId: child.id, coordinationRole: "worker" });
      expect(await visibleLeads()).not.toContain(child.id);
      expect((await source.fetchAgent(child.id))?.agent).toMatchObject({
        id: child.id,
        workspaceId: management.workspaceId,
        labels: { "paseo.parent-agent-id": lead.id },
      });
      await owner.setAgentMetadata(lead.id, { "paseo.coordination-role": "worker" });
      await manager.setLabels(lead.id, { "paseo.role": "worker" });
      await checkHistory("worker");
      const afterRoleChange = await call();
      expect(afterRoleChange.isError, JSON.stringify(afterRoleChange)).not.toBe(true);
      expect(afterRoleChange.structuredContent).toEqual(read.structuredContent);
      expect((await call(other)).isError).toBe(true);
      await owner.setAgentMetadata(lead.id, { "paseo.coordination-role": "lead" });
      await host.daemon.agentManager.setLabels(lead.id, { "paseo.role": "assistant" });
      await checkHistory("assistant");
      expect((await call()).structuredContent).toEqual(read.structuredContent);
      expect((await call(other)).isError).not.toBe(true);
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
      ).not.toBe(true);
      const start = (scriptName = "probe") =>
        client.callTool({
          name: "start_delegated_workspace_script",
          arguments: {
            projectId: target.projectId,
            workspaceId: target.workspaceId,
            scriptName,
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
      await owner.setAgentMetadata(lead.id, { "paseo.coordination-role": "worker" });
      await host.daemon.agentManager.setLabels(lead.id, { "paseo.role": "worker" });
      expect((await start("another")).isError).toBe(true);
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
