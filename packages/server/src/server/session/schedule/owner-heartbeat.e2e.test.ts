import { createHostClient } from "@getpaseo/client/node";
import { DaemonClient } from "../../test-utils/daemon-client.js";
import { expect, test } from "vitest";
import { createTestPaseoDaemon } from "../../test-utils/paseo-daemon.js";

test(
  "only direct native owner chat creates a bounded heartbeat, without scheduling through a provider",
  { timeout: 60_000 },
  async () => {
    const host = await createTestPaseoDaemon();
    const address = `127.0.0.1:${host.port}`;
    const untrusted = createHostClient(address, { clientId: "unverified-heartbeat" });
    const owner = new DaemonClient({
      url: `ws://${address}/ws`,
      clientId: "owner-heartbeat",
      socketPath: host.ownerEndpoint,
    });
    try {
      await Promise.all([untrusted.connect(), owner.connect()]);
      const create = () =>
        untrusted.createAgent({
          provider: "claude",
          cwd: host.workDir,
          labels: { "paseo.role": "assistant" },
        });
      const destination = await create();
      const sender = await create();
      const existing = await owner.scheduleCreate({
        prompt: "빌드 상태 확인",
        target: { type: "agent", agentId: destination.id },
        cadence: { type: "every", everyMs: 900_000 },
        maxRuns: 3,
        runOnCreate: false,
      });
      const text = '이 세션에서 5분마다 3시간 동안 "빌드 상태 확인" 예약해줘.';
      await expect(untrusted.sendAgentMessage(destination.id, text)).rejects.toThrow("소유자");
      await owner.sendAgentMessage(destination.id, text, { sourceAgentId: sender.id });
      expect((await owner.scheduleList()).schedules).toHaveLength(1);
      const before = Date.now();
      const messageId = "e03b54fe-fbdf-4d1b-8939-fa60fcab9b1e";
      await owner.sendAgentMessage(destination.id, text, {
        messageId,
        activeTurnBehavior: "queue",
      });
      await owner.sendAgentMessage(destination.id, text, {
        messageId,
        activeTurnBehavior: "queue",
      });
      await expect(
        owner.sendAgentMessage(
          destination.id,
          '이 세션에서 6분마다 3시간 동안 "빌드 상태 확인" 예약해줘.',
          { messageId, activeTurnBehavior: "queue" },
        ),
      ).rejects.toThrow("agent_request_key_conflict");
      const { schedules } = await owner.scheduleList();
      expect(schedules).toHaveLength(2);
      expect(schedules.find((schedule) => schedule.id === existing.schedule.id)).toEqual(
        existing.schedule,
      );
      const created = schedules.find((schedule) => schedule.id !== existing.schedule.id)!;
      expect(created).toMatchObject({
        target: { type: "agent", agentId: destination.id },
        cadence: { type: "every", everyMs: 300_000 },
        prompt: "빌드 상태 확인",
        maxRuns: null,
        lastRunAt: null,
      });
      expect(Date.parse(created.expiresAt!)).toBeGreaterThanOrEqual(before + 10_800_000);
      expect(Date.parse(created.expiresAt!)).toBeLessThanOrEqual(Date.now() + 10_800_000);
      expect(Date.parse(created.nextRunAt) - Date.parse(created.createdAt)).toBe(300_000);
      await owner.sendAgentMessage(destination.id, "/heartbeat every 5m runs 3: Check queue");
      expect(
        (await owner.scheduleList()).schedules.find((entry) => entry.prompt === "Check queue")
          ?.maxRuns,
      ).toBe(3);
    } finally {
      await Promise.allSettled([untrusted.close(), owner.close()]);
      await host.close();
    }
  },
);
