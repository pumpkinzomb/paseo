import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHostChannelTransport, createHostClient } from "@getpaseo/client/node";
import { expect, test } from "vitest";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";

test("an owner-linked cross-host Lead reports privately with durable receipts and exact authority", async () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  const starts: string[] = [];
  type Bound = { url: string; headers?: Record<string, string> };
  async function daemon() {
    const bindings = new Map<string, Bound>();
    const server = await createTestPaseoDaemon({
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        supportsMcpServers: true,
        beforeCreateSession: async (config) => {
          const tool = config.mcpServers?.paseo;
          if (tool?.type !== "http") return;
          const id = new URL(tool.url).searchParams.get("callerAgentId");
          if (id) bindings.set(id, tool);
        },
        onStartTurn(prompt) {
          starts.push(String(prompt));
        },
      }),
    });
    cleanups.push(() => server.close());
    return { server, bindings };
  }
  async function owner(server: TestPaseoDaemon) {
    const client = createHostClient(`127.0.0.1:${server.port}`, {
      clientId: randomUUID(),
      reconnect: { enabled: false },
      localCredential: async () =>
        (await readFile(join(server.paseoHome, "local-credential"), "utf8")).trim(),
    });
    cleanups.push(() => client.close());
    await client.connect();
    return client;
  }
  async function mcp(binding: Bound) {
    const client = new Client({ name: "upstream-report-e2e", version: "1" });
    cleanups.push(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL(binding.url), {
        requestInit: { headers: binding.headers },
      }),
    );
    return client;
  }
  function call(client: Client, name: string, args: Record<string, unknown> = {}) {
    return client.callTool({ name, arguments: args });
  }
  async function content(client: Client, name: string, args?: Record<string, unknown>) {
    const result = await call(client, name, args);
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return result.structuredContent as Record<string, unknown>;
  }
  const eventually = { timeout: 18_000, interval: 200 };
  try {
    const home = await daemon();
    const worker = await daemon();
    const third = await daemon();
    const a = await owner(home.server);
    const b = await owner(worker.server);
    const c = await owner(third.server);
    const bId = b.getLastServerInfoMessage()!.serverId;
    const aId = a.getLastServerInfoMessage()!.serverId;
    const host = await a.addHost({
      connection: `127.0.0.1:${worker.server.port}`,
      expectedServerId: bId,
    });
    const cHost = await c.addHost({
      connection: `127.0.0.1:${worker.server.port}`,
      expectedServerId: bId,
    });
    const status = (client: typeof a) => client.listHosts().then((value) => value.hosts[0]?.status);
    await expect
      .poll(() => Promise.all([status(a), status(c)]), eventually)
      .toEqual(["online", "online"]);

    const competitorCwd = join(worker.server.staticDir, "other");
    await mkdir(competitorCwd);
    const [supervisor, subordinate, unlinkedAgent] = await Promise.all([
      a.createAgent({
        provider: "codex",
        cwd: home.server.staticDir,
        title: "Home Lead",
        labels: { "paseo.role": "assistant" },
      }),
      b.createAgent({
        provider: "claude",
        cwd: worker.server.staticDir,
        title: "Project Lead",
        labels: { "paseo.role": "assistant" },
      }),
      b.createAgent({
        provider: "codex",
        cwd: competitorCwd,
        title: "Unlinked",
        labels: { "paseo.role": "assistant" },
      }),
    ]);
    const homeMcp = await mcp(home.bindings.get(supervisor.id)!);
    const subMcp = await mcp(worker.bindings.get(subordinate.id)!);
    const unlinked = await mcp(worker.bindings.get(unlinkedAgent.id)!);
    const spoofed = await mcp({
      url: `http://127.0.0.1:${worker.server.port}/mcp/agents?callerAgentId=${subordinate.id}`,
    });
    expect((await spoofed.listTools()).tools.map(({ name }) => name)).not.toContain(
      "report_to_home_lead",
    );
    const report = {
      reportId: randomUUID(),
      kind: "decision_required",
      text: "Review the read-only fixture result.",
    };
    const link = { projectLeadId: subordinate.id, serverId: bId };
    expect(await content(subMcp, "report_to_home_lead", report)).toEqual({
      status: "link_unavailable",
    });
    expect(await content(unlinked, "report_to_home_lead", report)).toEqual({
      status: "link_unavailable",
    });
    const workspaceId = (await b.fetchAgent(subordinate.id))!.agent.workspaceId!;
    const spoofedGrant = {
      bindingId: randomUUID(),
      coordinatorId: supervisor.id,
      subordinateId: subordinate.id,
      workspaceId,
      acknowledgedReportIds: [],
    };
    await expect(b.syncLinkedLeadReports(spoofedGrant)).rejects.toMatchObject({
      code: "permission_denied",
    });
    const cRoute = createHostClient(`127.0.0.1:${worker.server.port}`, {
      clientId: randomUUID(),
      reconnect: { enabled: false },
      transportFactory: createHostChannelTransport(c, bId, "unrelated-observer", null),
    });
    cleanups.push(() => cRoute.close());
    await cRoute.connect();
    await expect(cRoute.syncLinkedLeadReports(spoofedGrant)).rejects.toMatchObject({
      code: "permission_denied",
    });
    await c.removeHost(cHost.registrationId);

    await a.updateAgent(supervisor.id, { projectLeadLink: { ...link, linked: true } });
    const submittedStatuses = new Set(["queued", "delivered"]);
    await expect
      .poll(
        async () =>
          submittedStatuses.has(
            String((await content(subMcp, "report_to_home_lead", report)).status),
          ),
        eventually,
      )
      .toBe(true);
    const receipt = (reportId: string) =>
      content(subMcp, "get_home_lead_report_status", { reportId });
    await expect
      .poll(() => receipt(report.reportId), eventually)
      .toMatchObject({
        reportId: report.reportId,
        status: "delivered",
        supervisor: { serverId: aId, agentId: supervisor.id },
      });
    expect(await content(subMcp, "report_to_home_lead", report)).toMatchObject({
      status: "delivered",
    });
    expect(
      (await call(subMcp, "report_to_home_lead", { ...report, text: "Changed payload" })).isError,
    ).toBe(true);
    expect(
      (await call(subMcp, "report_to_home_lead", { ...report, coordinatorId: unlinkedAgent.id }))
        .isError,
    ).toBe(true);
    expect(
      await content(unlinked, "get_home_lead_report_status", { reportId: report.reportId }),
    ).toEqual({ status: "not_found" });

    const inbox = () => content(homeMcp, "list_linked_lead_reports");
    expect((await inbox()).reports).toEqual([
      expect.objectContaining({
        ...report,
        sender: { serverId: bId, agentId: subordinate.id, title: "Project Lead" },
      }),
    ]);
    expect((await content(subMcp, "list_linked_lead_reports")).reports).toEqual([]);
    expect((await a.fetchAgent(supervisor.id))?.agent.requiresAttention).toBe(true);

    await a.updateHost(host.registrationId, { enabled: false });
    const offline = { ...report, reportId: randomUUID(), kind: "progress" };
    expect(await content(subMcp, "report_to_home_lead", offline)).toMatchObject({
      status: "queued",
    });
    expect(await receipt(offline.reportId)).toMatchObject({ status: "queued" });
    expect((await inbox()).reports).toHaveLength(1);
    await a.updateHost(host.registrationId, { enabled: true });
    await expect
      .poll(() => receipt(offline.reportId), eventually)
      .toMatchObject({ status: "delivered" });
    expect((await inbox()).reports).toHaveLength(2);

    // An owner unlink followed by a fresh link must not revive an old queued report.
    await a.updateHost(host.registrationId, { enabled: false });
    const revoked = { ...report, reportId: randomUUID(), text: "Do not revive this old report" };
    expect(await content(subMcp, "report_to_home_lead", revoked)).toMatchObject({
      status: "queued",
    });
    await a.updateAgent(supervisor.id, { projectLeadLink: { ...link, linked: false } });
    await a.updateHost(host.registrationId, { enabled: true });
    await expect.poll(() => status(a), eventually).toBe("online");
    await a.updateAgent(supervisor.id, { projectLeadLink: { ...link, linked: true } });
    const fresh = { ...report, reportId: randomUUID(), text: "New link report" };
    // The old lease is still cached until the first admitted poll; wait for new binding
    // via the destination's private fixture file without touching any production state.
    await expect
      .poll(async () => {
        const roster = (await a.fetchAgent(supervisor.id))?.agent.metadata?.[
          "paseo.remote-project-leads.v1"
        ] as Array<{ reportBindingId: string }>;
        const state = JSON.parse(
          await readFile(join(worker.server.paseoHome, "project-lead-reports.json"), "utf8"),
        ) as {
          bindings: Array<{ bindingId: string }>;
        };
        return state.bindings.some(({ bindingId }) => bindingId === roster[0]!.reportBindingId);
      }, eventually)
      .toBe(true);
    expect(await content(subMcp, "report_to_home_lead", fresh)).toMatchObject({ status: "queued" });
    await expect
      .poll(() => receipt(fresh.reportId), eventually)
      .toMatchObject({ status: "delivered" });
    expect((await inbox()).reports).toHaveLength(3);
    expect((await inbox()).reports).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ reportId: revoked.reportId })]),
    );
    expect(await receipt(revoked.reportId)).toMatchObject({ status: "link_changed" });
    // No reverse host registration. The delegated worker reports directly without
    // prompting its project Lead and Home can reply by the returned sender address.
    expect((await b.listHosts()).hosts).toEqual([]);
    const delegated = await b.createAgent({
      provider: "codex",
      cwd: worker.server.staticDir,
      title: "Project worker",
      labels: { "paseo.parent-agent-id": subordinate.id, "paseo.parent-server-id": bId },
    });
    const outsider = await b.createAgent({
      provider: "codex",
      cwd: worker.server.staticDir,
      title: "Cross-host parent spoof",
      labels: { "paseo.parent-agent-id": subordinate.id, "paseo.parent-server-id": aId },
    });
    const delegateMcp = await mcp(worker.bindings.get(delegated.id)!);
    const outsiderMcp = await mcp(worker.bindings.get(outsider.id)!);
    const direct = { ...report, reportId: randomUUID(), text: "Synthetic worker update" };
    expect((await call(outsiderMcp, "report_to_home_lead", direct)).isError).toBe(true);
    expect((await call(delegateMcp, "report_to_home_lead", { ...direct, sender: { agentId: subordinate.id } })).isError).toBe(true);
    expect(await content(delegateMcp, "report_to_home_lead", direct)).toMatchObject({ status: "queued" });
    await expect.poll(() => content(delegateMcp, "get_home_lead_report_status", { reportId: direct.reportId }), eventually)
      .toMatchObject({ reportId: direct.reportId, status: "delivered", supervisor: { serverId: aId, agentId: supervisor.id } });
    expect(await receipt(direct.reportId)).toEqual({ status: "not_found" });
    expect((await inbox()).reports).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...direct, sender: { serverId: bId, agentId: delegated.id, title: "Project worker" } }),
    ]));
    const timeline = await a.fetchAgentTimeline(supervisor.id, {
      direction: "tail",
      limit: 20,
      projection: "canonical",
    });
    expect(timeline.entries).toEqual([]);
    expect(starts).toEqual([]);
    const returning = "Synthetic Home reply to the identified worker.";
    expect(await content(homeMcp, "send_agent_prompt", {
      serverId: bId, agentId: delegated.id, prompt: returning, notifyOnFinish: false,
    })).toMatchObject({ success:true });
    await expect.poll(() => starts.some((prompt) => prompt.includes(returning)), eventually).toBe(true);
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}, 80_000);
