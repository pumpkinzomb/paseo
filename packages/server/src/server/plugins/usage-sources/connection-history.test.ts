import { expect, test, vi } from "vitest";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { createTempDir } from "../../../test-utils/temp-dir.js";
import { join } from "node:path";
import { UsageSourceRegistry } from "./index.js";
import { UsageConnectionHistory, hasLegacyClaudeConnection } from "./connection-history.js";

async function fixture(run: (root: string) => Promise<void>) {
  await run(await createTempDir("usage-connection-history-"));
}

function registry(
  file: string,
  input: {
    connected?: boolean;
    enabled?: boolean;
    fails?: boolean;
    legacy?: (id: string) => Promise<boolean>;
  } = {},
) {
  const discover = vi.fn(async () => {
    if (input.fails) throw new Error("probe failed");
    return input.connected
      ? [{ key: "private-account-id", input: { token: "private-token" } }]
      : [];
  });
  const fetch = vi.fn(async () => ({ status: "available", windows: [] }));
  const r = new UsageSourceRegistry(
    Date.now,
    300_000,
    { warn: () => {} },
    undefined,
    undefined,
    new UsageConnectionHistory(file, input.legacy),
  );
  r.register({
    id: "claude",
    label: "Claude",
    isEnabled: () => input.enabled !== false,
    showWhenEmpty: () => false,
    discover,
    fetch,
  });
  return { r, discover, fetch };
}

test("successful discovery survives disconnect and a new registry without storing identity or tokens", async () => {
  await fixture(async (root) => {
    const file = join(root, "connections.json");
    const first = registry(file, { connected: true });
    expect((await first.r.listReports())[0]?.id).toBe("claude:private-account-id");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1, sources: ["claude"] });
    const restarted = registry(file);
    const [recovery] = await restarted.r.listReports();
    expect(recovery).toMatchObject({
      id: "claude:$source",
      account: {},
      report: { status: "error" },
    });
    expect(restarted.fetch).not.toHaveBeenCalled();
    expect((await registry(file).r.listReports())[0]?.id).toBe("claude:$source");
  });
});

test("disabled source with durable history does not probe, fetch, bootstrap or expose an action", async () => {
  await fixture(async (root) => {
    const file = join(root, "connections.json");
    await new UsageConnectionHistory(file).remember("claude");
    const legacy = vi.fn(async () => true);
    const disabled = registry(file, { enabled: false, legacy });
    expect(await disabled.r.listReports()).toEqual([]);
    expect(await disabled.r.listReports({ reportIds: ["claude:$source"] })).toEqual([]);
    expect(disabled.discover).not.toHaveBeenCalled();
    expect(disabled.fetch).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });
});

test("never-connected sources and failed discovery do not create recovery cards or markers", async () => {
  await fixture(async (root) => {
    const file = join(root, "connections.json");
    expect(await registry(file).r.listReports()).toEqual([]);
    expect(await registry(file, { fails: true }).r.listReports()).toEqual([]);
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    await new UsageConnectionHistory(file).remember("claude");
    const [failed] = await registry(file, { fails: true }).r.listReports();
    expect(failed?.report).toEqual({
      status: "error",
      error: "Usage account discovery failed. Retry or reconnect this source.",
    });
  });
});

test("legacy Claude OAuth metadata bootstraps only a source marker for existing disconnected users", async () => {
  await fixture(async (root) => {
    const metadata = join(root, ".claude.json"),
      file = join(root, "connections.json");
    await writeFile(
      metadata,
      JSON.stringify({
        oauthAccount: { accountUuid: "private-old-identity", emailAddress: "private@example.test" },
      }),
    );
    const previous = registry(file, {
      legacy: async (id) => id === "claude" && hasLegacyClaudeConnection(metadata),
    });
    expect((await previous.r.listReports())[0]?.id).toBe("claude:$source");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ version: 1, sources: ["claude"] });
    await unlink(metadata);
    expect((await registry(file).r.listReports())[0]?.id).toBe("claude:$source");
    expect(await hasLegacyClaudeConnection(metadata)).toBe(false);
    await writeFile(metadata, JSON.stringify({ hasCompletedOnboarding: true }));
    expect(await hasLegacyClaudeConnection(metadata)).toBe(false);
    await writeFile(metadata, "invalid JSON");
    await expect(hasLegacyClaudeConnection(metadata)).rejects.toThrow();
  });
});

test("concurrent discoveries retain every source and corrupt history is never overwritten", async () => {
  await fixture(async (root) => {
    const file = join(root, "connections.json"),
      history = new UsageConnectionHistory(file);
    await Promise.all([
      history.remember("claude"),
      history.remember("codex"),
      history.remember("grok"),
    ]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      version: 1,
      sources: ["claude", "codex", "grok"],
    });
    await writeFile(file, "invalid history");
    const broken = new UsageConnectionHistory(file);
    await expect(broken.has("claude")).rejects.toThrow();
    await expect(broken.remember("claude")).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("invalid history");
    await writeFile(file, JSON.stringify({ version: 1, sources: ["codex"] }));
    expect(await broken.has("codex")).toBe(true);
    await broken.remember("claude");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      version: 1,
      sources: ["claude", "codex"],
    });
  });
});
