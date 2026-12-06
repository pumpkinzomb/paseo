import { describe, expect, test } from "vitest";
import { buildNativeRerollTarget } from "./native-answer-reroll-target";

const target = {
  applicable: true,
  hostSupported: true,
  providerSupported: true,
  provider: "sample-adapter",
  configuredModel: "requested-model",
  runtimeModel: "actual-model",
  messageId: "last-message",
  boundary: { epoch: "tail", seq: 4 },
};

describe("native answer reroll target", () => {
  test("pins any eligible provider identity and uses the effective runtime model", () => {
    const ready = buildNativeRerollTarget(target);
    expect(ready).toMatchObject({
      provider: "sample-adapter",
      model: "actual-model",
      messageId: "last-message",
      boundary: { epoch: "tail", seq: 4 },
    });
    expect(buildNativeRerollTarget({ ...target, runtimeModel: null })?.model).toBe(
      "requested-model",
    );
    expect(
      buildNativeRerollTarget({ ...target, boundary: { epoch: "tail", seq: 5 } })?.identity,
    ).not.toBe(ready?.identity);
  });

  test.each([
    { applicable: false },
    { hostSupported: false },
    { providerSupported: false },
    { provider: undefined },
    { configuredModel: undefined, runtimeModel: null },
    { messageId: null },
    { boundary: null },
  ])("does not offer unsupported, stale or unidentifiable targets: %o", (changes) => {
    expect(buildNativeRerollTarget({ ...target, ...changes })).toBeNull();
  });
});
