import { expect, it } from "vitest";
import {
  canRetryAutomaticCompaction,
  paseoCompactionCeiling,
  compactionSetting,
} from "./context-compaction-policy.js";
import { resolveClaudeCompactionCeiling } from "./providers/claude/compaction-ceiling.js";
it("resolves each conversation against current capacity without changing provider limits", () => {
  expect(paseoCompactionCeiling(1000000, 65)).toBe(617500);
  expect(paseoCompactionCeiling(258400, 65, "codex")).toBe(167960);
  expect(paseoCompactionCeiling(1000000, 55)).toBe(522500);
  expect(paseoCompactionCeiling(1000000)).toBe(570000);
  expect(paseoCompactionCeiling(872000)).toBe(497040);
  expect(paseoCompactionCeiling(828400, undefined, "codex")).toBe(497040);
  expect(paseoCompactionCeiling(258400, undefined, "codex")).toBe(155040);
  expect(paseoCompactionCeiling(200000, 50, "codex")).toBe(100000);
  expect(paseoCompactionCeiling(1000000, 500000)).toBe(500000);
  expect(paseoCompactionCeiling(400000, 256000)).toBe(256000);
  expect(paseoCompactionCeiling(256000)).toBe(145920);
  expect(paseoCompactionCeiling(200000, 50)).toBe(95000);
  expect(paseoCompactionCeiling(200000, 128000)).toBe(128000);
  expect(paseoCompactionCeiling(200000, 256000)).toBeUndefined();
  expect(paseoCompactionCeiling(undefined, 50)).toBeUndefined();
  for (const value of [0, 100, 12.1, "40", Infinity, 9999, 2000001])
    expect(compactionSetting(value)).toBeUndefined();
});
it("uses Claude native session settings without overwriting explicit provider preferences", async () => {
  const input = {
    maxTokens: 400000,
    threshold: 60,
    env: {},
    cwd: "/tmp",
    loadFilesystemSettings: false,
    settings: {},
    extraArgs: undefined,
  };
  expect(
    await resolveClaudeCompactionCeiling({ ...input, maxTokens: 1_000_000, threshold: undefined }),
  ).toBe(570000);
  expect(
    await resolveClaudeCompactionCeiling({ ...input, maxTokens: 200000, threshold: undefined }),
  ).toBe(114000);
  expect(await resolveClaudeCompactionCeiling(input)).toBe(228000);
  expect(
    await resolveClaudeCompactionCeiling({ ...input, settings: { autoCompactWindow: 70000 } }),
  ).toBeUndefined();
});

import { resumeContextConfig } from "./stored-session-context.js";
it("binds the same window on resume and refresh without leaking it across threads or models", () => {
  const config = { provider: "claude", model: "claude-opus-4-8", cwd: "/tmp" };
  const handle = { provider: "claude", sessionId: "a" };
  const lastUsage = { contextWindowUsedTokens: 71999, contextWindowMaxTokens: 1000000 };
  const saved = { lastSessionContext: { ...handle, ...lastUsage, model: config.model } };
  for (const source of [saved, { lastUsage, persistence: handle, config }]) {
    expect(resumeContextConfig(config, handle, source).resumedContextWindow).toBe(1000000);
    expect(
      resumeContextConfig(config, { ...handle, sessionId: "b" }, source).resumedContextWindow,
    ).toBeUndefined();
    expect(
      resumeContextConfig({ ...config, model: "other" }, handle, source).resumedContextWindow,
    ).toBeUndefined();
  }
});

it("spaces retries after failure, shortens the gap near capacity and respects policy changes", () => {
  const prior = { used: 470504, max: 828400, setting: 55 };
  for (const used of [470504, 475867, 477609, 479926, 482258, 484332, 490577])
    expect(canRetryAutomaticCompaction(prior, { ...prior, used })).toBe(false);
  expect(canRetryAutomaticCompaction(prior, { ...prior, used: 511924 })).toBe(true);
  expect(canRetryAutomaticCompaction(prior, { ...prior, setting: 50 })).toBe(true);
  expect(canRetryAutomaticCompaction(prior, { ...prior, max: 600000 })).toBe(true);
  const near = { ...prior, used: 828000 };
  expect(canRetryAutomaticCompaction(near, { ...near, used: 828199 })).toBe(false);
  expect(canRetryAutomaticCompaction(near, { ...near, used: 828200 })).toBe(true);
});
