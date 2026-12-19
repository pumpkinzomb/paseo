import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DaemonClient } from "../../test-utils/daemon-client.js";
import { createHostClient } from "@getpaseo/client/node";
import { createPaseoApi } from "@getpaseo/client";
import { expect, test } from "vitest";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../../test-utils/paseo-daemon.js";
import type { FinishSubscription } from "./index.js";
import { OWNER_PROJECT_LEAD_LINKS_KEY } from "../project-lead-links.js";

const address = (daemon: TestPaseoDaemon) => `127.0.0.1:${daemon.port}`;
const openOwner = (daemon: TestPaseoDaemon) =>
  new DaemonClient({
    clientId: randomUUID(),
    url: `ws://${address(daemon)}/ws`,
    socketPath: daemon.ownerEndpoint,
  });
async function openMcp(daemon: TestPaseoDaemon, id: string) {
  const token = daemon.daemon.agentManager.getAgentMcpToken(id);
  if (!token) throw new Error("Missing test agent MCP registration");
  const client = new Client({ name: "management-assignment-fixture", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://${address(daemon)}/_internal/mcp/agents`), {
      requestInit: { headers: { Authorization: "Bearer " + token } },
    }),
  );
  return client;
}

const contents = (body: unknown) => (typeof body === "string" ? body : JSON.stringify(body));

test(
  "only a provider-accepted linked local assignment attributes its directly owned worker",
  { timeout: 65_000 },
  async () => {
    const turns: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let releaseAssignment!: () => void;
    const liveAssignment = new Promise<void>((resolve) => {
      releaseAssignment = resolve;
    });
    let releaseWorker!: () => void;
    const liveWorker = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    const host = await createTestPaseoDaemon({
      agentClients: {
        claude: createTestAgentClient("claude", {
          onStartTurn: (prompt) => turns.push(contents(prompt)),
          beforeTurnComplete: async (prompt) => {
            if (contents(prompt).includes("hold-manager-assignment")) await liveAssignment;
            else if (
              contents(prompt).includes("hold-worker") ||
              contents(prompt).includes("hold-reused") ||
              contents(prompt).includes("other-active-task")
            )
              await liveWorker;
            else if (contents(prompt).includes("hold-ordinary")) await gate;
          },
        }),
      },
    });
    const remote = await createTestPaseoDaemon();
    const owner = openOwner(host);
    const client = createHostClient(address(host), { clientId: randomUUID() });
    const peerClient = createHostClient(address(remote), { clientId: randomUUID() });
    const mcps: Client[] = [];
    try {
      await Promise.all([owner.connect(), client.connect(), peerClient.connect()]);
      const register = async (name: string, daemon = host, boot = client) => {
        const cwd = join(daemon.workDir, name);
        await mkdir(cwd);
        const workspaceId = (
          await boot.createWorkspace({ source: { kind: "directory", path: cwd } })
        ).workspace!.id;
        const lead = await boot.createAgent({
          provider: "claude",
          cwd,
          workspaceId,
          labels: { "paseo.role": "assistant" },
        });
        return lead.id;
      };
      const managerId = await register("Manager");
      const leadId = await register("ProjectLead");
      const otherId = await register("OtherLead");
      const remoteLeadId = await register("RemoteLead", remote, peerClient);
      const manager = await openMcp(host, managerId);
      const lead = await openMcp(host, leadId);
      const unrelated = await openMcp(host, otherId);
      mcps.push(manager, lead, unrelated);
      const send = (
        mcp: Client,
        agentId: string,
        prompt: string,
        extra: Record<string, unknown> = {},
      ) => mcp.callTool({ name: "send_agent_prompt", arguments: { agentId, prompt, ...extra } });
      const work = (mcp: Client, assignmentId: string) =>
        mcp.callTool({
          name: "create_agent",
          arguments: {
            provider: "claude/haiku",
            title: "Worker",
            initialPrompt: "hold-worker",
            managementAssignmentId: assignmentId,
          },
        });
      const records = async (): Promise<FinishSubscription[]> =>
        JSON.parse(
          await readFile(join(host.paseoHome, "finish-subscriptions.json"), "utf8").catch(
            () => "[]",
          ),
        );
      const denied = await send(manager, leadId, "forbidden", { trackManagementAssignment: true });
      expect(denied.isError).toBe(true);
      const proposed = await lead.callTool({
        name: "request_project_lead_link",
        arguments: {
          agentId: managerId,
          direction: "supervisor",
        },
      });
      expect(proposed.isError, JSON.stringify(proposed)).not.toBe(true);
      const requestId = (proposed.structuredContent as { request: { id: string } }).request.id;
      const negotiated = await manager.callTool({
        name: "respond_to_project_lead_request",
        arguments: { requestId, decision: "accept" },
      });
      expect(negotiated.structuredContent).toMatchObject({ status: "linked" });
      // A negotiated roster link exists but has no native owner grant for automatic status publication.
      expect(
        (
          await send(manager, leadId, "forbidden negotiated only", {
            trackManagementAssignment: true,
          })
        ).isError,
      ).toBe(true);
      await owner.updateAgent(managerId, {
        projectLeadLink: { projectLeadId: leadId, linked: true },
      });
      await owner.sendAgentMessage(leadId, "hold-ordinary");
      await expect
        .poll(() => turns.some((text) => text.includes("hold-ordinary")), { timeout: 12_000 })
        .toBe(true);
      const queued = await send(manager, leadId, "hold-manager-assignment", {
        trackManagementAssignment: true,
      });
      expect(queued.isError, JSON.stringify(queued)).not.toBe(true);
      const assignmentId = (queued.structuredContent as { messageId: string }).messageId;
      expect(assignmentId).toBeTruthy();
      expect(
        (await records()).find((record) => record.messageId === assignmentId)
          ?.acceptedManagementAssignment,
      ).toBeUndefined();
      expect((await work(lead, assignmentId)).isError).toBe(true);
      expect((await work(unrelated, assignmentId)).isError).toBe(true);
      const api = createPaseoApi(client);
      const serverId = peerClient.getLastServerInfoMessage()!.serverId;
      await api.hosts.add({
        connection: address(remote),
        expectedServerId: serverId,
        label: "Remote",
      });
      await expect
        .poll(async () => (await api.hosts.list()).hosts[0]?.status, { timeout: 12_000 })
        .toBe("online");
      expect(
        (
          await send(manager, remoteLeadId, "forbidden remote", {
            serverId,
            trackManagementAssignment: true,
          })
        ).isError,
      ).toBe(true);
      await api.dispose();
      release();
      await expect
        .poll(
          async () =>
            (await records()).find((record) => record.messageId === assignmentId)
              ?.acceptedManagementAssignment,
          { timeout: 12_000 },
        )
        .toMatchObject({
          id: assignmentId,
          managerAgentId: managerId,
          leadAgentId: leadId,
          serverId: client.getLastServerInfoMessage()!.serverId,
        });
      expect(
        turns.some((text) => text.includes(assignmentId) && !text.includes("hold-ordinary")),
      ).toBe(true);
      const originalOwnerLink = (await records()).find(
        (record) => record.messageId === assignmentId,
      )?.acceptedManagementAssignment?.ownerLinkId;
      expect(originalOwnerLink).toBeTruthy();
      const worker = await work(lead, assignmentId);
      expect(worker.isError, JSON.stringify(worker)).not.toBe(true);
      await expect
        .poll(
          async () =>
            (await records()).some(
              (record) =>
                record.callerAgentId === leadId && record.managementAssignment?.id === assignmentId,
            ),
          { timeout: 12_000 },
        )
        .toBe(true);
      const ordinaryWorker = await lead.callTool({
        name: "create_agent",
        arguments: {
          provider: "claude/haiku",
          title: "Reusable worker",
          initialPrompt: "independent tiny assignment",
        },
      });
      expect(ordinaryWorker.isError, JSON.stringify(ordinaryWorker)).not.toBe(true);
      const reusedId = (ordinaryWorker.structuredContent as { agentId: string }).agentId;
      expect(
        (await records()).some(
          (record) => record.childAgentId === reusedId && record.managementAssignment !== undefined,
        ),
      ).toBe(false);
      const reuse = await send(lead, reusedId, "hold-reused", {
        managementAssignmentId: assignmentId,
      });
      expect(reuse.isError, JSON.stringify(reuse)).not.toBe(true);
      await expect
        .poll(
          async () =>
            (await records()).some(
              (record) =>
                record.childAgentId === reusedId &&
                record.managementAssignment?.id === assignmentId,
            ),
          { timeout: 12_000 },
        )
        .toBe(true);
      const wrong = await work(lead, randomUUID());
      expect(wrong.isError).toBe(true);
      releaseAssignment();
      await owner.sendAgentMessage(leadId, "other-active-task", { activeTurnBehavior: "queue" });
      await expect
        .poll(() => turns.some((text) => text.includes("other-active-task")), { timeout: 12_000 })
        .toBe(true);
      // The genuine original worker keeps its durable assignment, but a copied ID
      // in the Lead's unrelated new turn cannot recruit additional workers.
      expect(
        (await records()).some((record) => record.managementAssignment?.id === assignmentId),
      ).toBe(true);
      expect((await work(lead, assignmentId)).isError).toBe(true);
      await owner.updateAgent(managerId, {
        projectLeadLink: { projectLeadId: leadId, linked: false },
      });
      expect((await work(lead, assignmentId)).isError).toBe(true);
      await owner.updateAgent(managerId, {
        projectLeadLink: { projectLeadId: leadId, linked: true },
      });
      const renewed = (await owner.fetchAgent(managerId))!.agent.metadata?.[
        OWNER_PROJECT_LEAD_LINKS_KEY
      ] as Record<string, string>;
      expect(renewed[leadId]).toBeTruthy();
      expect(renewed[leadId]).not.toBe(originalOwnerLink);
    } finally {
      release();
      releaseAssignment();
      releaseWorker();
      await Promise.allSettled([
        ...mcps.map((mcp) => mcp.close()),
        owner.close(),
        client.close(),
        peerClient.close(),
      ]);
      await remote.close();
      await host.close();
    }
  },
);

test(
  "a busy manager can read and acknowledge its exact addressed worker outcome without approving the original request",
  { timeout: 60_000 },
  async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const turns: string[] = [];
    const host = await createTestPaseoDaemon({
      agentClients: {
        claude: createTestAgentClient("claude", {
          onStartTurn: (prompt) => turns.push(contents(prompt)),
          beforeTurnComplete: async (prompt) => {
            if (
              contents(prompt).includes("hold-assigned-lead") ||
              contents(prompt).includes("manager-busy")
            )
              await gate;
          },
        }),
      },
    });
    const owner = openOwner(host);
    const mcps: Client[] = [];
    try {
      await owner.connect();
      const lead = async (name: string) => {
        const cwd = join(host.workDir, name);
        await mkdir(cwd);
        const workspaceId = (
          await owner.createWorkspace({ source: { kind: "directory", path: cwd } })
        ).workspace!.id;
        return (
          await owner.createAgent({
            provider: "claude",
            cwd,
            workspaceId,
            labels: { "paseo.role": "assistant" },
          })
        ).id;
      };
      const [managerId, leadId, unrelatedId] = await Promise.all([
        lead("manager"),
        lead("project"),
        lead("unrelated"),
      ]);
      const [manager, project, unrelated] = await Promise.all([
        openMcp(host, managerId),
        openMcp(host, leadId),
        openMcp(host, unrelatedId),
      ]);
      mcps.push(manager, project, unrelated);
      await owner.updateAgent(managerId, {
        projectLeadLink: { projectLeadId: leadId, linked: true },
      });
      const assign = await manager.callTool({
        name: "send_agent_prompt",
        arguments: {
          agentId: leadId,
          prompt: "hold-assigned-lead",
          trackManagementAssignment: true,
        },
      });
      expect(assign.isError, JSON.stringify(assign)).not.toBe(true);
      const assignmentId = (assign.structuredContent as { messageId: string }).messageId;
      await expect
        .poll(
          async () => {
            const data: FinishSubscription[] = JSON.parse(
              await readFile(join(host.paseoHome, "finish-subscriptions.json"), "utf8"),
            );
            return data.some((record) => record.acceptedManagementAssignment?.id === assignmentId);
          },
          { timeout: 10_000 },
        )
        .toBe(true);
      await owner.sendAgentMessage(managerId, "manager-busy");
      await expect
        .poll(() => turns.some((text) => text.includes("manager-busy")), { timeout: 12_000 })
        .toBe(true);
      const work = await project.callTool({
        name: "create_agent",
        arguments: {
          provider: "claude/haiku",
          title: "worker permission fixture",
          initialPrompt: "edit the disposable fixture.txt",
          settings: { modeId: "default" },
          managementAssignmentId: assignmentId,
        },
      });
      expect(work.isError, JSON.stringify(work)).not.toBe(true);
      const workerId = (work.structuredContent as { agentId: string }).agentId;
      const pending = async () =>
        (await owner.fetchAgent(workerId))!.agent.pendingPermissions ?? [];
      await expect.poll(async () => (await pending()).length, { timeout: 12_000 }).toBe(1);
      const requestId = (await pending())[0]!.id;
      const list = async (mcp: Client) =>
        (
          await mcp.callTool({
            name: "list_management_outcomes",
            arguments: {},
          })
        ).structuredContent as { outcomes: { id: string; requestId?: string; event: string }[] };
      await expect
        .poll(async () => (await list(manager)).outcomes, { timeout: 10_000 })
        .toMatchObject([{ requestId, event: "permission-required" }]);
      const id = (await list(manager)).outcomes[0]!.id;
      expect((await list(unrelated)).outcomes).toEqual([]);
      expect(
        (
          await unrelated.callTool({
            name: "acknowledge_management_outcome",
            arguments: { outcomeId: id },
          })
        ).structuredContent,
      ).toEqual({ handled: false });
      expect(turns.some((text) => text.includes("Outcome ID:"))).toBe(false);
      expect(
        (
          await manager.callTool({
            name: "acknowledge_management_outcome",
            arguments: { outcomeId: id },
          })
        ).structuredContent,
      ).toEqual({ handled: true });
      expect((await pending()).map((request) => request.id)).toEqual([requestId]);
      expect((await list(manager)).outcomes).toEqual([]);
    } finally {
      release();
      await Promise.allSettled([...mcps.map((mcp) => mcp.close()), owner.close()]);
      await host.close();
    }
  },
);
