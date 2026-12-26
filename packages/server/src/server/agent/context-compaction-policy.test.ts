import { expect, it } from "vitest";
import { paseoCompactionCeiling, compactionSetting } from "./context-compaction-policy.js";
import { resolveClaudeCompactionCeiling } from "./providers/claude/compaction-ceiling.js";
it("resolves each conversation against current capacity without changing provider limits", () => {
  expect(paseoCompactionCeiling(1000000)).toBe(522500);
  expect(paseoCompactionCeiling(872000)).toBe(455620);
  expect(paseoCompactionCeiling(828400, undefined, "codex")).toBe(455620);
  expect(paseoCompactionCeiling(258400, undefined, "codex")).toBe(142120);
  expect(paseoCompactionCeiling(200000, 50, "codex")).toBe(100000);
  expect(paseoCompactionCeiling(1000000, 500000)).toBe(500000);
  expect(paseoCompactionCeiling(400000, 256000)).toBe(256000);
  expect(paseoCompactionCeiling(256000)).toBe(133760);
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
  ).toBe(522500);
  expect(
    await resolveClaudeCompactionCeiling({ ...input, maxTokens: 200000, threshold: undefined }),
  ).toBe(104500);
  expect(await resolveClaudeCompactionCeiling(input)).toBe(228000);
  expect(
    await resolveClaudeCompactionCeiling({ ...input, settings: { autoCompactWindow: 70000 } }),
  ).toBeUndefined();
});
