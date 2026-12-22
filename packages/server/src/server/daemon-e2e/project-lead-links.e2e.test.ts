import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PROJECT_LEAD_LINKS_KEY } from "@getpaseo/protocol/project-lead-links";
import { expect, test } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createDaemonTestContext } from "../test-utils/index.js";
import { saveLocalProductGap } from "../agent/tools/paseo-product-gap.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";

async function startLeadDaemon(root: string) {
  const launches: { url: string; headers?: Record<string, string> }[] = [];
  const ctx = await createDaemonTestContext({
    paseoHomeRoot: join(root, "state"),
    mcpEnabled: true,
    agentClients: createTestAgentClients({
      supportsMcpServers: true,
      additionalModes: { codex: [{ id: "auto-review", label: "Auto-review" }] },
      beforeCreateSession: async (config) => {
        const server = config.mcpServers?.paseo;
        if (server?.type === "http") launches.push(server);
      },
    }),
  });
  // The runtime URL is common to every agent. Match the actual injected connection.
  const runtimeFor = (id: string) => {
    const token = ctx.daemon.daemon.agentManager.getAgentMcpToken(id);
    const server =
      token && launches.find((entry) => entry.headers?.Authorization === "Bearer " + token);
    if (!server) throw Error("No interactive MCP launch for this test agent");
    return server;
  };
  return { ctx, runtimeFor };
}

test("desktop owner links independent leads and the coordinator can discover and prompt them", async () => {
  const root = await createTempDir("paseo-project-leads-e2e-");
  const cwdA = join(root, "coordinator");
  const cwdB = join(root, "company");
  await Promise.all([mkdir(cwdA), mkdir(cwdB)]);
  const { ctx, runtimeFor } = await startLeadDaemon(root);
  const owner = new DaemonClient({
    url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    socketPath: ctx.daemon.ownerEndpoint,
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
    await expect(ctx.client.patchDaemonConfig({ maintenanceLeadRoute: route })).rejects.toThrow(
      "Authenticated owner permission",
    );
    await expect(
      owner.patchDaemonConfig({
        maintenanceLeadRoute: { ...route, workspaceId: "wks_wrong" },
      }),
    ).rejects.toThrow("active registered maintenance workspace");
    expect(
      (await owner.patchDaemonConfig({ maintenanceLeadRoute: route })).config.maintenanceLeadRoute,
    ).toEqual(route);
    expect((await owner.getDaemonConfig()).config.maintenanceLeadRoute).toEqual(route);
    expect(
      JSON.parse(await readFile(join(ctx.daemon.paseoHome, "config.json"), "utf8")).daemon
        .maintenanceLeadRoute,
    ).toEqual(route);
    expect(
      (await owner.patchDaemonConfig({ maintenanceLeadRoute: null })).config.maintenanceLeadRoute,
    ).toBeNull();
    const configPath = join(ctx.daemon.paseoHome, "config.json");
    const persisted = JSON.parse(await readFile(configPath, "utf8"));
    expect(persisted.daemon.maintenanceLeadRoute).toBeNull();
    await writeFile(
      configPath,
      JSON.stringify({
        ...persisted,
        daemon: { ...persisted.daemon, maintenanceLeadRoute: route },
      }),
    );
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
    const server = runtimeFor(coordinator.id);
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: server.headers },
      }),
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
              item.name === "agent_finished" &&
              item.status === "completed" &&
              item.detail.type === "plain_text" &&
              item.detail.text?.includes(company.id),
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
    await removeTempDir(root);
  }
}, 60_000);

test("a bound lead creates a visible independent project lead and that lead can own workers", async () => {
  const root = await createTempDir("paseo-create-project-lead-e2e-");
  const cwdA = join(root, "company");
  const cwdB = join(cwdA, "lead work");
  const cwdC = join(cwdA, "second lead");
  const cwdD = join(root, "other company");
  await Promise.all([cwdB, cwdC, cwdD].map((cwd) => mkdir(cwd, { recursive: true })));
  const { ctx, runtimeFor } = await startLeadDaemon(root);
  const owner = new DaemonClient({
    url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    socketPath: ctx.daemon.ownerEndpoint,
  });
  const clients: Client[] = [];
  const connect = async (name: string, url: string, headers?: Record<string, string>) => {
    const client = new Client({ name, version: "1" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers },
      }),
    );
    return client;
  };
  const bound = async (id: string) => {
    const server = runtimeFor(id);
    return connect(id, server.url, server.headers);
  };
  const call = (client: Client, name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args });
  const result = (callResult: Awaited<ReturnType<typeof call>>) => {
    expect(callResult.isError, JSON.stringify(callResult.content)).not.toBe(true);
    return callResult.structuredContent as {
      id?: string;
      workspaceId?: string;
      agentId?: string;
      modeId?: string | null;
      reused?: boolean;
    };
  };
  try {
    await owner.connect();
    const room = (await owner.createWorkspace({ source: { kind: "directory", path: cwdA } }))
      .workspace!;
    const parent = await owner.createAgent({
      provider: "codex",
      cwd: cwdA,
      workspaceId: room.id,
      title: "Coordinator",
      labels: { "paseo.role": "assistant" },
    });
    const parentMcp = await bound(parent.id);
    // Requests without the launch binding are rejected before tool discovery.
    await expect(connect("legacy", runtimeFor(parent.id).url)).rejects.toThrow(/401|Unauthorized/i);
    const prepare = {
      isolation: "local",
      path: cwdB,
      projectId: room.projectId,
      forProjectLead: true,
    };
    const workspace = result(await call(parentMcp, "create_workspace", prepare));
    const workspaceId = workspace.workspaceId!;
    expect(workspaceId).toBeTruthy();
    const request = { workspaceId, title: "Research Lead", provider: "claude/sonnet" };
    const schema = (await parentMcp.listTools()).tools.find(
      ({ name }) => name === "create_project_lead",
    );
    expect(schema?.inputSchema.properties?.modeId).toBeDefined();
    const invalid = await call(parentMcp, "create_project_lead", { ...request, modeId: "bogus" });
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid.content)).toContain("Invalid mode 'bogus'");
    const [first, second] = (
      await Promise.all([
        call(parentMcp, "create_project_lead", request),
        call(parentMcp, "create_project_lead", request),
      ])
    ).map(result);
    expect(first.agentId).toBe(second.agentId);
    expect([first.reused, second.reused].sort()).toEqual([false, true]);
    const childId = first.agentId!;
    const child = (await owner.fetchAgent(childId))!.agent;
    expect(child).toMatchObject({
      title: "Research Lead",
      provider: "claude",
      workspaceId,
      currentModeId: "auto",
    });
    expect(first.modeId).toBe("auto");
    expect(
      result(await call(parentMcp, "create_project_lead", { ...request, modeId: "default" })),
    ).toMatchObject({ agentId: childId, reused: true, modeId: "auto" });
    expect(child.labels).toEqual({ "paseo.role": "assistant" });
    const conversation = await owner.getDefaultAssistantConversation({ agentId: childId });
    expect(conversation.error).toBeFalsy();
    expect(conversation.conversation?.segments.map((segment) => segment.agentId)).toEqual([
      childId,
    ]);
    const source = (await owner.fetchWorkspaces()).entries.find(
      (candidate) => candidate.id === workspaceId,
    );
    expect(source).toBeDefined();
    expect(source?.parentWorkspaceId).toBeFalsy();
    expect(source?.projectId).toBe(room.projectId);
    expect((await call(parentMcp, "list_project_leads", {})).structuredContent).toMatchObject({
      leads: [{ agentId: childId, workspaceId }],
    });
    const childMcp = await bound(childId);
    const newWorkspaceId = result(
      await call(childMcp, "create_workspace", {
        ...prepare,
        path: cwdC,
      }),
    ).workspaceId!;
    const grandchildId = result(
      await call(childMcp, "create_project_lead", {
        workspaceId: newWorkspaceId,
        title: "Sub-project Lead",
        provider: "codex/gpt-5.4",
      }),
    ).agentId!;
    expect((await owner.fetchAgent(grandchildId))?.agent.currentModeId).toBe("auto-review");
    expect((await owner.fetchAgent(grandchildId))?.agent.labels).toEqual({
      "paseo.role": "assistant",
    });
    const task = result(
      await call(childMcp, "create_agent", {
        title: "Worker",
        provider: "claude/sonnet",
        initialPrompt: "Echo a short acknowledgment",
        notifyOnFinish: false,
      }),
    );
    expect((await owner.fetchAgent(task.agentId!))?.agent.labels["paseo.parent-agent-id"]).toBe(
      childId,
    );
    expect((await call(await bound(task.agentId!), "create_project_lead", request)).isError).toBe(
      true,
    );
    const spareRoom = (await owner.createWorkspace({ source: { kind: "directory", path: cwdD } }))
      .workspace!;
    expect(spareRoom.projectId).not.toBe(room.projectId);
    const spare = await owner.createAgent({
      provider: "codex",
      cwd: cwdD,
      workspaceId: spareRoom.id,
      title: "Already existing Lead",
      labels: { "paseo.role": "assistant" },
    });
    const spareMcp = await bound(spare.id);
    const proposals = "list_project_lead_requests";
    const propose = "request_project_lead_link";
    const respond = "respond_to_project_lead_request";
    const getProposal = (response: Awaited<ReturnType<typeof call>>) => {
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      return (response.structuredContent as { request: { id: string } }).request.id;
    };
    await owner.updateAgent(parent.id, {
      projectLeadLink: { projectLeadId: childId, linked: false },
    });
    const sameProject = getProposal(
      await call(childMcp, propose, {
        agentId: parent.id,
        direction: "supervisor",
      }),
    );
    expect(
      (await call(parentMcp, respond, { requestId: sameProject, decision: "accept" }))
        .structuredContent,
    ).toMatchObject({ status: "linked", coordinatorId: parent.id, projectLeadId: childId });
    const asOwner = `/lead-link subordinate ${spare.id}`;
    await expect(ctx.client.sendAgentMessage(parent.id, asOwner)).rejects.toThrow(
      "Authenticated owner",
    );
    const requestId = getProposal(
      await call(spareMcp, propose, {
        agentId: parent.id,
        direction: "supervisor",
      }),
    );
    expect((await call(parentMcp, proposals, {})).structuredContent).toMatchObject({
      requests: [{ id: requestId, coordinatorId: parent.id, projectLeadId: spare.id }],
    });
    expect((await call(childMcp, proposals, {})).structuredContent).toEqual({ requests: [] });
    expect((await call(spareMcp, respond, { requestId, decision: "accept" })).isError).toBe(true);
    expect((await call(childMcp, respond, { requestId, decision: "accept" })).isError).toBe(true);
    const linkedIds = async () =>
      (
        (await call(parentMcp, "list_project_leads", {})).structuredContent as {
          leads: { agentId: string }[];
        }
      ).leads.map((lead) => lead.agentId);
    expect(await linkedIds()).not.toContain(spare.id);
    expect(
      (await call(parentMcp, respond, { requestId, decision: "accept" })).structuredContent,
    ).toMatchObject({ status: "linked", projectLeadId: spare.id });
    expect(await linkedIds()).toContain(spare.id);
    expect(
      (await call(childMcp, propose, { agentId: spare.id, direction: "subordinate" })).isError,
    ).toBe(true);
    const unlink = () =>
      owner.updateAgent(parent.id, { projectLeadLink: { projectLeadId: spare.id, linked: false } });
    const unlinkTool = "unlink_project_lead";
    expect(
      (await call(await bound(task.agentId!), unlinkTool, { agentId: spare.id })).structuredContent,
    ).toEqual({ agentId: spare.id, removed: false });
    expect(await linkedIds()).toContain(spare.id);
    expect((await call(childMcp, unlinkTool, { agentId: spare.id })).structuredContent).toEqual({
      agentId: spare.id,
      removed: false,
    });
    expect(await linkedIds()).toContain(spare.id);
    expect((await call(parentMcp, unlinkTool, { agentId: spare.id })).structuredContent).toEqual({
      agentId: spare.id,
      removed: true,
    });
    expect(await linkedIds()).not.toContain(spare.id);
    expect(await linkedIds()).toContain(childId);
    const incoming = getProposal(
      await call(parentMcp, propose, { agentId: spare.id, direction: "subordinate" }),
    );
    expect(
      (await call(spareMcp, respond, { requestId: incoming, decision: "accept" }))
        .structuredContent,
    ).toMatchObject({ status: "linked" });
    await unlink();
    const stale = getProposal(
      await call(spareMcp, propose, { agentId: childId, direction: "supervisor" }),
    );
    await expect(owner.sendAgentMessage(parent.id, asOwner)).resolves.toBeDefined();
    expect(await linkedIds()).toContain(spare.id);
    expect((await call(childMcp, respond, { requestId: stale, decision: "accept" })).isError).toBe(
      true,
    );
    expect((await owner.fetchAgent(spare.id))?.agent).toMatchObject({
      id: spare.id,
      labels: { "paseo.role": "assistant" },
      workspaceId: spareRoom.id,
    });
    expect((await owner.fetchAgent(task.agentId!))?.agent.labels["paseo.parent-agent-id"]).toBe(
      childId,
    );
    result(
      await call(parentMcp, "send_agent_prompt", {
        agentId: childId,
        prompt: "Confirm this isolated research assignment.",
        notifyOnFinish: true,
      }),
    );
    await expect
      .poll(
        async () =>
          (
            await owner.fetchAgentTimeline(childId, {
              direction: "tail",
              limit: 25,
              projection: "canonical",
            })
          ).entries.some(
            ({ item }) =>
              item.type === "tool_call" &&
              item.agentMessage?.sender.id === parent.id &&
              item.agentMessage.text === "Confirm this isolated research assignment.",
          ),
        { timeout: 9000 },
      )
      .toBe(true);
    await expect
      .poll(
        async () =>
          (
            await owner.fetchAgentTimeline(parent.id, {
              direction: "tail",
              limit: 25,
              projection: "canonical",
            })
          ).entries.some(
            ({ item }) =>
              item.type === "tool_call" &&
              item.name === "agent_finished" &&
              item.status === "completed" &&
              item.detail.type === "plain_text" &&
              item.detail.text?.includes(childId),
          ),
        { timeout: 9000 },
      )
      .toBe(true);

    // A recovered coordinator can still talk after its original volume has moved away.
    const nextCwd = join(root, "next lead checkout");
    const preparedCwd = join(root, "prepared lead checkout");
    await Promise.all([mkdir(nextCwd), mkdir(preparedCwd)]);
    const prepared = result(
      await call(parentMcp, "create_workspace", { ...prepare, path: preparedCwd }),
    );
    expect((await call(parentMcp, "create_workspace", { ...prepare, path: cwdA })).isError).toBe(
      true,
    );
    const originalCallerCwd = (await owner.fetchAgent(parent.id))?.agent.cwd;
    await rename(cwdA, join(root, "coordinator volume removed"));
    const [createdWorkspace, createdLead] = await Promise.all([
      call(parentMcp, "create_workspace", { ...prepare, path: nextCwd }),
      call(parentMcp, "create_project_lead", {
        ...request,
        workspaceId: prepared.workspaceId,
        title: "Lead after disconnecting the original workspace",
      }),
    ]);
    expect(
      [Boolean(createdWorkspace.isError), Boolean(createdLead.isError)],
      JSON.stringify([createdWorkspace.content, createdLead.content]),
    ).toEqual([false, false]);
    const newLead = (await owner.fetchAgent(result(createdLead).agentId!))?.agent;
    expect(newLead).toMatchObject({ workspaceId: prepared.workspaceId });
    expect(await realpath(newLead!.cwd)).toBe(await realpath(preparedCwd));

    await rename(nextCwd, join(root, "destination volume removed"));
    const unavailableDestination = await call(parentMcp, "create_project_lead", {
      ...request,
      workspaceId: result(createdWorkspace).workspaceId,
      title: "Do not create in a missing checkout",
    });
    expect(unavailableDestination.isError).toBe(true);
    expect(JSON.stringify(unavailableDestination.content)).toContain("Directory not found:");
    expect((await owner.fetchAgent(parent.id))?.agent).toMatchObject({
      id: parent.id,
      cwd: originalCallerCwd,
      workspaceId: room.id,
    });
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
    await owner.close();
    await ctx.cleanup();
    await removeTempDir(root);
  }
}, 60_000);

test("a personal coordinator can review pending defects after a provider handoff", async () => {
  const root = await createTempDir("neko-coordinator-handoff-");
  const { ctx, runtimeFor } = await startLeadDaemon(root);
  const owner = new DaemonClient({
    url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    socketPath: ctx.daemon.ownerEndpoint,
  });
  const pending = async (id: string) => {
    const server = runtimeFor(id);
    const mcp = new Client({ name: "coordinator-test", version: "1" });
    try {
      await mcp.connect(
        new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: { headers: server.headers },
        }),
      );
      const response = await mcp.callTool({ name: "list_passive_lead_notes", arguments: {} });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const external = await mcp.callTool({
        name: "external_agent",
        arguments: { action: "list" },
      });
      // Lead and coordinator share the external routes, while pending defects
      // still require the personal coordinator, including after handoff.
      expect(external.isError, JSON.stringify(external.content)).not.toBe(true);
      expect(external.structuredContent?.targets).toMatchObject([
        { name: "Duet", provider: "duet" },
      ]);
      // A snapshot without a shared window must not start capture or show a chooser.
      const window = await mcp.callTool({
        name: "desktop_window",
        arguments: { action: "snapshot" },
      });
      expect(window.isError).toBe(true);
      expect(JSON.stringify(window.content)).toContain("Start window sharing");
      return response.structuredContent?.pendingDefects;
    } finally {
      await mcp.close();
    }
  };
  try {
    await owner.connect();
    await owner.manageExternalAgents({
      kind: "add",
      name: "Duet",
      provider: "duet",
      address: "https://claude.ai/duet",
    });
    const first = (await owner.ensureDefaultAssistant({ newSession: true, provider: "codex" }))
      .agent!;
    const reportId = await saveLocalProductGap(ctx.daemon.paseoHome, "reporter", {
      symptom: "Missing tab",
      reproduction: "Reload",
      expected: "Keep tab",
    });
    expect(await pending(first.id)).toBeUndefined();
    await owner.updateAgent(first.id, { name: "Nova", labels: { "neko.coordinator": "true" } });
    const expected = [expect.objectContaining({ reportId })];
    expect(await pending(first.id)).toEqual(expected);
    const source = (await owner.fetchAgent(first.id))!.agent!;
    const moved = await owner.ensureDefaultAssistant({
      newSession: true,
      provider: "claude",
      handoff: { sourceAgentId: first.id, sourceUpdatedAt: source.updatedAt, text: "Continue" },
    });
    expect(moved.error).toBeNull();
    expect(await pending(moved.agent!.id)).toEqual(expected);
    const workspaceId = first.workspaceId!;
    expect(
      (await owner.fetchWorkspaces()).entries.find((row) => row.id === workspaceId)
        ?.personalCoordinator,
    ).toBe(true);
    await expect(owner.archiveAgent(first.id)).rejects.toThrow(/coordinator/i);
    await expect(owner.deleteAgent(moved.agent!.id)).rejects.toThrow(/coordinator/i);
    expect((await owner.archiveWorkspace(workspaceId, undefined, { force: true })).error).toMatch(
      /coordinator/i,
    );
    expect((await owner.fetchAgent(moved.agent!.id))?.agent?.id).toBe(moved.agent!.id);
    expect(await pending(moved.agent!.id)).toEqual(expected);
  } finally {
    await owner.close();
    await ctx.cleanup();
    await removeTempDir(root);
  }
}, 60_000);
