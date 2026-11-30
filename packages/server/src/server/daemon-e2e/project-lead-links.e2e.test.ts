import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PROJECT_LEAD_LINKS_KEY } from "@getpaseo/protocol/project-lead-links";
import { expect, test } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createDaemonTestContext } from "../test-utils/index.js";

test("desktop owner links independent leads and the coordinator can discover and prompt them", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-project-leads-e2e-"));
  const cwdA = join(root, "coordinator");
  const cwdB = join(root, "company");
  await Promise.all([mkdir(cwdA), mkdir(cwdB)]);
  const ctx = await createDaemonTestContext({
    paseoHomeRoot: join(root, "state"),
    mcpEnabled: true,
  });
  const owner = new DaemonClient({
    url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    localCredential: async () =>
      (await readFile(join(ctx.daemon.paseoHome, "local-credential"), "utf8")).trim(),
  });
  const mcp = new Client({ name: "project-leads-test", version: "1" });
  try {
    await owner.connect();
    const createLead = (cwd: string, title: string) =>
      owner.createAgent({
        provider: "codex",
        cwd,
        title,
        labels: { "paseo.role": "assistant" },
      });
    const coordinator = await createLead(cwdA, "Coordinator");
    const company = await createLead(cwdB, "Company");
    const before = (await owner.fetchAgent(company.id))!.agent;
    const route = { agentId: company.id, workspaceId: before.workspaceId! };
    expect(before.workspaceId).toBeTruthy();
    await expect(ctx.client.patchDaemonConfig({ maintenanceLeadRoute: route }))
      .rejects.toThrow("Authenticated owner permission");
    await expect(owner.patchDaemonConfig({
      maintenanceLeadRoute: { ...route, workspaceId: "wks_wrong" },
    })).rejects.toThrow("active registered maintenance workspace");
    expect((await owner.patchDaemonConfig({ maintenanceLeadRoute: route })).config.maintenanceLeadRoute)
      .toEqual(route);
    expect((await owner.getDaemonConfig()).config.maintenanceLeadRoute).toEqual(route);
    expect(JSON.parse(await readFile(join(ctx.daemon.paseoHome, "config.json"), "utf8"))
      .daemon.maintenanceLeadRoute).toEqual(route);
    expect((await owner.patchDaemonConfig({ maintenanceLeadRoute: null })).config.maintenanceLeadRoute)
      .toBeNull();
    const configPath = join(ctx.daemon.paseoHome, "config.json");
    const persisted = JSON.parse(await readFile(configPath, "utf8"));
    expect(persisted.daemon.maintenanceLeadRoute).toBeNull();
    await writeFile(configPath, JSON.stringify({
      ...persisted,
      daemon: { ...persisted.daemon, maintenanceLeadRoute: route },
    }));
    expect(await owner.reloadDaemonConfig()).toMatchObject({
      appliedPaths: expect.arrayContaining(["daemon.maintenanceLeadRoute"]),
      restartRequiredPaths: expect.not.arrayContaining(["daemon.maintenanceLeadRoute"]),
    });
    expect((await owner.getDaemonConfig()).config.maintenanceLeadRoute).toEqual(route);
    const input = { projectLeadId: company.id, linked: true };
    await expect(
      ctx.client.updateAgent(coordinator.id, { projectLeadLink: input }),
    ).rejects.toThrow("Authenticated owner permission");
    await owner.updateAgent(coordinator.id, { projectLeadLink: input });
    expect(
      (await owner.fetchAgent(coordinator.id))?.agent.metadata?.[PROJECT_LEAD_LINKS_KEY],
    ).toEqual([company.id]);
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${ctx.daemon.port}/mcp/agents?callerAgentId=${coordinator.id}`),
      ),
    );
    const list = () => mcp.callTool({ name: "list_project_leads", arguments: {} });
    expect((await list()).structuredContent).toEqual({
      leads: [
        expect.objectContaining({
          agentId: company.id,
          title: "Company",
          workspaceId: before.workspaceId,
        }),
      ],
    });
    const send = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        agentId: company.id,
        prompt: "Reply with a short acknowledgment of this test.",
        notifyOnFinish: true,
      },
    });
    expect(send.isError, JSON.stringify(send.content)).not.toBe(true);
    const readCompanyTimeline = () =>
      owner.fetchAgentTimeline(company.id, {
        direction: "tail",
        limit: 25,
        projection: "canonical",
      });
    await expect
      .poll(
        async () =>
          (await readCompanyTimeline()).entries.some(
            ({ item }) =>
              item.type === "tool_call" &&
              item.agentMessage?.sender.id === coordinator.id &&
              item.agentMessage.text === "Reply with a short acknowledgment of this test.",
          ),
        { timeout: 9000 },
      )
      .toBe(true);
    await expect
      .poll(
        async () => {
          const timeline = await owner.fetchAgentTimeline(coordinator.id, {
            direction: "tail",
            limit: 25,
            projection: "canonical",
          });
          return timeline.entries.some(
            ({ item }) =>
              item.type === "tool_call" &&
              item.agentMessage?.sender.id === company.id &&
              item.agentMessage.event === "finished",
          );
        },
        { timeout: 9000 },
      )
      .toBe(true);

    await owner.updateAgent(coordinator.id, { projectLeadLink: { ...input, linked: false } });
    expect((await list()).structuredContent).toEqual({ leads: [] });
    const after = (await owner.fetchAgent(company.id))!.agent;
    expect(after).toMatchObject({
      id: before.id,
      labels: before.labels,
      workspaceId: before.workspaceId,
    });
    expect(after.archivedAt).toBeFalsy();
    await owner.updateAgent(coordinator.id, { projectLeadLink: input });
    await mcp.close();
    await owner.deleteAgent(coordinator.id);
    expect((await owner.fetchAgent(company.id))?.agent).toMatchObject({
      id: before.id,
      labels: before.labels,
      workspaceId: before.workspaceId,
    });
    expect((await readCompanyTimeline()).entries.length).toBeGreaterThan(0);
  } finally {
    await mcp.close();
    await owner.close();
    await ctx.cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
