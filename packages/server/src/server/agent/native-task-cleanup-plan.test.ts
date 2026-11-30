import { expect, test } from "vitest";
import {
  assertNativeTaskCascadeOwned,
  orderNativeTaskCleanup,
} from "./native-task-cleanup-plan.js";

const root = { provider: "codex", sessionId: "root", descendants: ["child", "grandchild"] };
const child = { provider: "codex", sessionId: "child", descendants: ["grandchild"] };
const otherProvider = { provider: "claude", sessionId: "child", descendants: [] };
const external = {
  id: "another-room",
  provider: "codex",
  persistence: {
    provider: "codex",
    sessionId: "local-reference",
    nativeHandle: "grandchild",
  },
};

test("refuses a cascade that would remove a conversation borrowed by another task", () => {
  expect(() => assertNativeTaskCascadeOwned(root, new Set(["worker"]), [external])).toThrow(
    "another Paseo conversation",
  );
  expect(() =>
    assertNativeTaskCascadeOwned(root, new Set([external.id]), [external]),
  ).not.toThrow();
  expect(() => assertNativeTaskCascadeOwned(otherProvider, new Set(), [external])).not.toThrow();
});

test("removes known children before their native parents without comparing providers", () => {
  expect(orderNativeTaskCleanup([root, child, otherProvider])).toEqual([
    child,
    root,
    otherProvider,
  ]);
  expect(() => orderNativeTaskCleanup([root, { ...child, descendants: ["root"] }])).toThrow(
    "leaf order",
  );
});


test("retains ambiguous native identities indexed under a second provider profile", () => {
  const alias = {
    ...external,
    provider: "codex-company",
    persistence: { ...external.persistence, provider: "codex-company" },
  };
  expect(() =>
    assertNativeTaskCascadeOwned(root, new Set([alias.id]), [alias]),
  ).toThrow("another Paseo conversation");
});
