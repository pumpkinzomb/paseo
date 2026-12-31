import contribute from "../index.server.js";
import { it, expect, vi } from "vitest";
import { createClaudeWake } from "./claude-startup.js";
import { fetchUsage, claudeKeychainAccount } from "./usage.js";
it("joins simultaneous checks and never spins on the same expiry", async () => {
  let time = 0;
  const start = vi.fn(async () => {
    throw Error("offline");
  });
  const wake = createClaudeWake(start, () => time);
  await Promise.all([wake(1), wake(1), wake(1)]);
  await wake(2);
  time = 30 * 60_000 - 1;
  await wake(1);
  expect(start).toHaveBeenCalledTimes(1);
  time++;
  await Promise.all([wake(1), wake(1)]);
  time += 30 * 60_000;
  await wake(1);
  expect(start).toHaveBeenCalledTimes(2);
  await wake(2);
  expect(start).toHaveBeenCalledTimes(3);
});
it("re-reads only after waking the matching native login and never uses the stale value", async () => {
  let ready = false;
  const route = {
    store: "keychain" as const,
    service: "Claude Code-credentials",
    account: claudeKeychainAccount(),
  };
  const wakeNative = vi.fn(async () => {
    ready = true;
  });
  const lookup = {
    platform: "darwin" as const,
    now: () => 1000,
    wakeNative,
    readKeychainCredentials: async () => ({
      claudeAiOauth: {
        accessToken: ready ? "renewed" : "stale",
        refreshToken: "fixture",
        expiresAt: ready ? 5000 : 100,
      },
    }),
  };
  const api = vi.fn(
    async () => new Response(JSON.stringify({ five_hour: { utilization: 12, resets_at: null } })),
  );
  for (const other of [
    { ...route, service: "other" },
    { ...route, account: "other-user" },
  ]) {
    expect((await fetchUsage({ route: other }, api, lookup)).status).toBe("unavailable");
  }
  expect(wakeNative).not.toHaveBeenCalled();
  expect(api).not.toHaveBeenCalled();
  expect((await fetchUsage({ route }, api, lookup)).status).toBe("available");
  expect(wakeNative).toHaveBeenCalledOnce();
  expect(api).toHaveBeenCalledOnce();
});

it("waits exactly thirty minutes between distinct Claude Code wake attempts, even after failure", async () => {
  let time = 100;
  const start = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  const wake = createClaudeWake(start, () => time);
  await wake(10);
  time += 30 * 60_000 - 1;
  await wake(11);
  expect(start).toHaveBeenCalledTimes(1);
  time++;
  await Promise.all([wake(11), wake(11)]);
  expect(start).toHaveBeenCalledTimes(2);
  time += 30 * 60_000;
  await wake(11);
  expect(start).toHaveBeenCalledTimes(3);
  time += 30 * 60_000;
  await wake(11);
  expect(start).toHaveBeenCalledTimes(3);
});

it("registers Claude with dormant account verification and native profile locators", () => {
  const registerUsageSource = vi.fn();
  contribute({ registerUsageSource } as unknown as Parameters<typeof contribute>[0]);
  expect(registerUsageSource).toHaveBeenCalledWith(
    expect.objectContaining({
      verifiesDormantAccount: true,
      locatorEnvKeys: expect.arrayContaining([
        "CLAUDE_CONFIG_DIR",
        "CLAUDE_SECURESTORAGE_CONFIG_DIR",
      ]),
    }),
  );
});
