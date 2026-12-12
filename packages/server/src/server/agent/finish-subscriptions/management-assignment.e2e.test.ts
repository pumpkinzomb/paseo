import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createHostClient } from "@getpaseo/client/node";
import { createPaseoApi } from "@getpaseo/client";
import { expect, test } from "vitest";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../../test-utils/paseo-daemon.js";
import type { FinishSubscription } from "./index.js";

const address = (daemon: TestPaseoDaemon) => `127.0.0.1:${daemon.port}`;
const openOwner = (daemon: TestPaseoDaemon) =>
  new DaemonClient({
    clientId: randomUUID(),
    url: `ws://${address(daemon)}/ws`,
    localCredential: async () =>
      (await readFile(join(daemon.paseoHome, "local-credential"), "utf8")).trim(),
  });
async function openMcp(daemon: TestPaseoDaemon, id: string) {
  const sign = Reflect.get(daemon.daemon.agentManager, "mcpCallerTokenFor") as (
    id: string,
  ) => string;
  const client = new Client({ name: "management-assignment-fixture", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(
      new URL(`http://${address(daemon)}/mcp/agents?callerAgentId=${id}`),
      { requestInit: { headers: { Authorization: "Bearer " + sign(id) } } },
    ),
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
    const host = await createTestPaseoDaemon({
      agentClients: {
        claude: createTestAgentClient("claude", {
          onStartTurn: (prompt) => turns.push(contents(prompt)),
          beforeTurnComplete: async (prompt) => {
            if (
              contents(prompt).includes("hold-manager-assignment") ||
              contents(prompt).includes("hold-worker")
            )
              await liveAssignment;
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
        const cwd = join(daemon.staticDir, name);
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
      await owner.updateAgent(managerId, {
        projectLeadLink: { projectLeadId: leadId, linked: true },
      });
      await owner.sendAgentMessage(leadId, "hold-ordinary");
      await expect.poll(() => turns.some((text) => text.includes("hold-ordinary"))).toBe(true);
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
      await expect.poll(async () => (await api.hosts.list()).hosts[0]?.status).toBe("online");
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
      const worker = await work(lead, assignmentId);
      expect(worker.isError, JSON.stringify(worker)).not.toBe(true);
      await expect
        .poll(async () =>
          (await records()).some(
            (record) =>
              record.callerAgentId === leadId && record.managementAssignment?.id === assignmentId,
          ),
        )
        .toBe(true);
      const wrong = await work(lead, randomUUID());
      expect(wrong.isError).toBe(true);
      await owner.updateAgent(managerId, {
        projectLeadLink: { projectLeadId: leadId, linked: false },
      });
      expect((await work(lead, assignmentId)).isError).toBe(true);
    } finally {
      release();
      releaseAssignment();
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
