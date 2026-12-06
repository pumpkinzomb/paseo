import { describe, expect, it } from "vitest";
import {
  captureStoredSessionContext,
  mergeSessionUsage,
  readStoredSessionContext,
} from "./stored-session-context.js";

describe.each(["claude", "codex", "cursor", "pi", "opencode", "omp"])("%s context", (provider) => {
  const binding = { provider, sessionId: "bound-session", model: "known-model" };
  const measured = { contextWindowUsedTokens: 193_190, contextWindowMaxTokens: 1_000_000 };

  it("retains the measurement when a subsequent event reports only billing or the same capacity", () => {
    const usage = mergeSessionUsage(measured, {
      outputTokens: 0,
      contextWindowMaxTokens: 1_000_000,
    });
    const saved = captureStoredSessionContext(usage, binding);
    expect(readStoredSessionContext(saved, binding)).toEqual(measured);
    expect(readStoredSessionContext(saved, { ...binding, model: "new-model" })).toBeUndefined();
    expect(
      readStoredSessionContext(saved, { ...binding, sessionId: "new-session" }),
    ).toBeUndefined();
  });

  it("does not report stale occupancy after an explicit reset or an incompatible capacity update", () => {
    expect(
      captureStoredSessionContext(mergeSessionUsage(measured, {}, true), binding),
    ).toBeUndefined();
    expect(
      captureStoredSessionContext(
        mergeSessionUsage(measured, { contextWindowMaxTokens: 200_000 }),
        binding,
      ),
    ).toBeUndefined();
    expect(
      captureStoredSessionContext(mergeSessionUsage(undefined, { outputTokens: 5 }), binding),
    ).toBeUndefined();
  });
});
