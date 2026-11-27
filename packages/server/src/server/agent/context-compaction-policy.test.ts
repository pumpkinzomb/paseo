import { expect, test } from "vitest";
import {
  paseoCompactionCeiling,
  reachedPaseoCompactionCeiling,
} from "./context-compaction-policy.js";
import { resolveClaudeCompactionCeiling } from "./providers/claude/compaction-ceiling.js";

test.each([undefined, null, 200_000, 499_999, 500_000, Infinity, NaN])(
  "does not change models with unknown or small context: %s",
  (max) => expect(paseoCompactionCeiling(max)).toBeUndefined(),
);

test("keeps actual context capacity separate and triggers at 500k inclusive", () => {
  const sample = { contextWindowMaxTokens: 1_000_000, contextWindowUsedTokens: 499_999 };
  expect(reachedPaseoCompactionCeiling(sample)).toBe(false);
  sample.contextWindowUsedTokens++;
  expect(reachedPaseoCompactionCeiling(sample)).toBe(true);
  expect(sample.contextWindowMaxTokens).toBe(1_000_000);
});

test("Claude only gets the native 500k setting for a verified large window without an override", async () => {
  const input = {
    maxTokens: 1_000_000,
    env: {},
    cwd: "/",
    loadFilesystemSettings: false,
    settings: {},
    extraArgs: undefined,
  };
  expect(await resolveClaudeCompactionCeiling(input)).toBe(500_000);
  expect(await resolveClaudeCompactionCeiling({ ...input, maxTokens: 200_000 })).toBeUndefined();
  expect(
    await resolveClaudeCompactionCeiling({
      ...input,
      settings: { modelSettings: { opus: { autoCompactWindow: 300_000 } } },
    }),
  ).toBeUndefined();
  expect(
    await resolveClaudeCompactionCeiling({
      ...input,
      env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "35" },
    }),
  ).toBeUndefined();
  expect(
    await resolveClaudeCompactionCeiling({
      ...input,
      extraArgs: { autocompact: "300k" },
    }),
  ).toBeUndefined();
});
