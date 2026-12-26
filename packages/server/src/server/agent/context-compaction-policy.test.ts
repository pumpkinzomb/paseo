import { expect, it } from "vitest";
import { paseoCompactionCeiling, compactionSetting } from "./context-compaction-policy.js";
import { resolveClaudeCompactionCeiling } from "./providers/claude/compaction-ceiling.js";
it("resolves each conversation against current capacity without changing provider limits", () => {
  expect(paseoCompactionCeiling(1000000)).toBe(512000);
  expect(paseoCompactionCeiling(512001)).toBe(512000);
  for (const max of [512000, 475000, 400000, 258400])
    expect(paseoCompactionCeiling(max)).toBeUndefined();
  expect(paseoCompactionCeiling(1000000, 500000)).toBe(500000);
  expect(paseoCompactionCeiling(400000, 256000)).toBe(256000);
  expect(paseoCompactionCeiling(256000)).toBeUndefined();
  expect(paseoCompactionCeiling(200000, 50)).toBe(100000);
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
  ).toBe(512000);
  expect(
    await resolveClaudeCompactionCeiling({ ...input, maxTokens: 200000, threshold: undefined }),
  ).toBeUndefined();
  expect(await resolveClaudeCompactionCeiling(input)).toBe(240000);
  expect(
    await resolveClaudeCompactionCeiling({ ...input, settings: { autoCompactWindow: 70000 } }),
  ).toBeUndefined();
});
