import { createPaseoApi } from "@getpaseo/client";
import { createHostChannelTransport, createHostClient } from "@getpaseo/client/node";
import { afterEach, expect, test } from "vitest";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/paseo-daemon.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});

async function startDaemon(options?: Parameters<typeof createTestPaseoDaemon>[0]) {
  const daemon = await createTestPaseoDaemon(options);
  cleanup.push(() => daemon.close());
  return daemon;
}

async function connect(instance: TestPaseoDaemon) {
  const client = createHostClient(`127.0.0.1:${instance.port}`, {
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
  });
  cleanup.push(() => client.close());
  await client.connect();
  return client;
}

test("host metrics arrive through the selected routed daemon, never the origin", async () => {
  const finish = Promise.withResolvers<void>();
  const b = await startDaemon({
    agentClients: createTestAgentClients({ beforeTurnComplete: () => finish.promise }),
  });
  const a = await startDaemon();
  const origin = await connect(a);
  const paseo = createPaseoApi(origin);
  cleanup.push(() => paseo.dispose());
  const selected = await connect(b);
  await paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]?.status, { timeout: 15_000 })
    .toBe("online");
  const serverId = b.daemon.getServerId()!;
  const routed = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: "host-metrics-route",
    reconnect: { enabled: false },
    transportFactory: createHostChannelTransport(origin, serverId, "host-metrics", null),
  });
  cleanup.push(() => routed.close());
  await routed.connect();
  expect(routed.getLastServerInfoMessage()?.serverId).toBe(b.daemon.getServerId());
  expect(routed.getLastServerInfoMessage()?.serverId).not.toBe(a.daemon.getServerId());
  const lead = await selected.createAgent({
    provider: "claude",
    cwd: b.staticDir,
    title: "Metrics-test lead",
    labels: { "paseo.role": "assistant" },
  });
  try {
    await selected.sendAgentMessage(lead.id, "Wait for the test to finish.");
    await expect.poll(() => b.daemon.agentManager.hasInFlightRun(lead.id)).toBe(true);
    const metrics = await routed.getHostMetrics();
    expect(metrics).toMatchObject({ runningLeadCount: 1, sampledAt: expect.any(String) });
    expect(metrics.disks[0]).toMatchObject({ kind: "system", availableBytes: expect.any(Number) });
    expect(await origin.getHostMetrics()).toMatchObject({ runningLeadCount: 0 });
    expect(await selected.getHostMetrics()).toMatchObject({ runningLeadCount: 1 });
  } finally {
    finish.resolve();
  }
});
