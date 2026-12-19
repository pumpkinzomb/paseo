import { it, expect } from "vitest";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { saveLocalProductGap } from "./paseo-product-gap.js";
it("keeps a single local reproduction without routing private task history", async () => {
  const home = await mkdtemp(join(tmpdir(), "neko-inbox-"));
  try {
    const report = { symptom: "lost tab", reproduction: "refresh", expected: "tab remains" };
    const id = await saveLocalProductGap(home, "lead", report);
    expect(await saveLocalProductGap(home, "lead", report)).toBe(id);
    await expect(
      saveLocalProductGap(home, "lead", { ...report, history: "extra" }),
    ).rejects.toThrow();
    expect(await readdir(join(home, "maintenance-inbox-v1"))).toEqual([id + ".json"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("retains a report across a changed route and clears it only after dispatch", async () => {
  const { createProductGapRelay, pendingProductGaps } = await import("./paseo-product-gap.js");
  const home = await mkdtemp(join(tmpdir(), "neko-relay-"));
  try {
    const reportId = await saveLocalProductGap(home, "sender", {
      symptom: "missing",
      reproduction: "reload",
      expected: "visible",
    });
    let route: { agentId: string; workspaceId: string } | null = null;
    let sent = Promise.withResolvers<void>();
    let count = 0;
    let guard: (() => Promise<void>) | undefined;
    const flush = createProductGapRelay(home, {
      configuredRoute: () => route,
      workspaceRegistry: { get: async () => ({}) } as never,
      agentStorage: {
        get: async () => ({ id: "lead", workspaceId: "ws", labels: { "paseo.role": "assistant" } }),
      } as never,
      logger: { warn: () => {} } as never,
      agentMessages: () =>
        ({
          enqueue: async (msg: { validateBeforeDispatch: () => Promise<void> }) => {
            count++;
            guard = msg.validateBeforeDispatch;
            return { dispatched: sent.promise };
          },
        }) as never,
    });
    await flush();
    expect(count).toBe(0);
    route = { workspaceId: "ws", agentId: "lead" };
    await flush();
    await flush();
    expect(count).toBe(1);
    expect((await pendingProductGaps(home))[0]?.reportId).toBe(reportId);
    await guard!();
    route = null;
    await expect(guard!()).rejects.toThrow();
    sent.reject(Error("changed"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(await pendingProductGaps(home)).toHaveLength(1);
    sent = Promise.withResolvers<void>();
    route = { workspaceId: "ws", agentId: "lead" };
    await flush();
    expect(count).toBe(2);
    sent.resolve();
    await expect.poll(async () => pendingProductGaps(home)).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
it("flushes reports on startup and changes made via the daemon config store", async () => {
  const { DaemonConfigStore } = await import("../../daemon-config-store.js");
  const { MutableDaemonConfigSchema } = await import("@getpaseo/protocol/messages");
  const { watchProductGapRoute } = await import("./paseo-product-gap.js");
  const home = await mkdtemp(join(tmpdir(), "neko-route-"));
  try {
    const store = new DaemonConfigStore(
      home,
      MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: false } }),
    );
    let count = 0;
    const off = watchProductGapRoute(store, () => {
      count++;
    });
    expect(count).toBe(1);
    await store.patch({
      maintenanceLeadRoute: {
        agentId: "12345678-1234-4234-8234-123456789012",
        workspaceId: "wks_test",
      },
    });
    expect(count).toBe(2);
    off();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
