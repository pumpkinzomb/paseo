import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createHostClient } from "@getpaseo/client/node";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { expect, test } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test(
  "owner chat hands off an existing worker without recreating it or accepting a stale assignment",
  { timeout: 60_000 },
  async () => {
    const host = await createTestPaseoDaemon();
    const address = `127.0.0.1:${host.port}`;
    const source = createHostClient(address, { clientId: "handoff-ordinary-connection" });
    const owner = new DaemonClient({
      url: `ws://${address}/ws`,
      clientId: "handoff-native-owner",
      socketPath: host.ownerEndpoint,
    });
    try {
      await Promise.all([source.connect(), owner.connect()]);
      const makeWorkspace = async (name: string) => {
        const cwd = join(host.workDir, name);
        await mkdir(cwd);
        const result = await owner.createWorkspace({ source: { kind: "directory", path: cwd } });
        return { cwd, workspaceId: result.workspace!.id, provider: "claude" as const };
      };
      const fixture = await makeWorkspace("Documentation");
      const otherProject = await makeWorkspace("Schedules");
      const leadLabels = { "paseo.role": "assistant" };
      const original = await owner.createAgent({ ...fixture, labels: leadLabels });
      const next = await owner.createAgent({ ...fixture });
      const other = await owner.createAgent({ ...otherProject, labels: leadLabels });
      await owner.setAgentMetadata(next.id, { "paseo.coordination-role": "lead" });
      const worker = await owner.createAgent({
        ...fixture,
        labels: { "paseo.parent-agent-id": original.id, feature: "docs-preview" },
      });
      await host.daemon.agentManager.appendTimelineItem(worker.id, {
        type: "assistant_message",
        text: "Existing documentation task",
      });
      const command = `/handoff-worker ${worker.id} ${original.id}`;
      const send = (connection: DaemonClient | typeof source, leadId: string, text = command) =>
        connection.sendAgentMessage(leadId, text, { messageId: randomUUID() });
      await expect(send(source, next.id)).rejects.toThrow(/only the owner/i);
      await expect(send(owner, other.id)).rejects.toThrow(/same active project/i);
      await expect(
        send(owner, next.id, `/handoff-worker ${worker.id} ${randomUUID()}`),
      ).rejects.toThrow(/expected lead|two distinct leads/i);
      expect((await owner.fetchAgent(worker.id))?.agent.labels["paseo.parent-agent-id"]).toBe(
        original.id,
      );
      const messageId = randomUUID();
      await owner.sendAgentMessage(next.id, command, { messageId });
      await owner.sendAgentMessage(next.id, command, { messageId });
      const assertParentWatch = (expected: string[]) => {
        const db = new DatabaseSync(join(host.paseoHome, "paseo.db"), { readOnly: true });
        try {
          const rows = db
            .prepare(
              "SELECT subscriber_agent_id FROM agent_subscriptions WHERE target_agent_id=? AND target_server_id IS NULL AND bound_to_parent=1",
            )
            .all(worker.id);
          expect(rows.map((row) => row.subscriber_agent_id)).toEqual(expected);
        } finally {
          db.close();
        }
      };
      assertParentWatch([next.id]);
      const moved = (await owner.fetchAgent(worker.id))?.agent;
      expect(moved).toMatchObject({
        id: worker.id,
        workspaceId: fixture.workspaceId,
        labels: { "paseo.parent-agent-id": next.id, feature: "docs-preview" },
      });
      expect((await owner.fetchAgentTimeline(worker.id, { storedOnly: true })).entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            item: expect.objectContaining({ text: "Existing documentation task" }),
          }),
        ]),
      );
      await expect(
        send(owner, original.id, `/handoff-worker ${worker.id} ${other.id}`),
      ).rejects.toThrow(/expected lead|two distinct leads/i);
      expect((await owner.fetchAgent(worker.id))?.agent.labels["paseo.parent-agent-id"]).toBe(
        next.id,
      );
      const offer = `/offer-worker-handoff ${worker.id} ${next.id}`;
      await expect(
        source.sendAgentMessage(original.id, offer, {
          messageId: randomUUID(),
          activeTurnBehavior: "queue",
        }),
      ).rejects.toThrow(/only the owner/i);
      await owner.sendAgentMessage(original.id, "Summarize the documentation fixture.", {
        messageId: randomUUID(),
      });
      await owner.waitForFinish(original.id, 15_000);
      await send(owner, original.id, offer);
      const serverId = owner.getLastServerInfoMessage()!.serverId;
      const manager = host.daemon.agentManager;
      expect(manager.readLocalWorkerHandoffOffer(original.id, serverId)).toMatchObject({
        workerId: worker.id,
      });
      expect(manager.readLocalWorkerHandoffOffer(next.id, serverId)).toBeNull();
      assertParentWatch([next.id]);
      expect((await owner.fetchAgent(worker.id))?.agent.labels["paseo.parent-agent-id"]).toBe(
        next.id,
      );
      await manager.changeWorkRole(worker.id, { kind: "worker", parentAgentId: original.id });
      assertParentWatch([original.id]);
      await manager.changeWorkRole(worker.id, { kind: "lead" });
      assertParentWatch([]);
      await manager.changeWorkRole(worker.id, { kind: "worker", parentAgentId: next.id });
      assertParentWatch([next.id]);
      await manager.detachAgent(worker.id);
      assertParentWatch([]);
    } finally {
      await Promise.allSettled([source.close(), owner.close()]);
      await host.close();
    }
  },
);
