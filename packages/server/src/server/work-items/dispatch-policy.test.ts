import { expect, test } from "vitest";
import { planDispatch, type DispatchNode } from "./dispatch-policy.js";

function node(id: string, state: DispatchNode["state"], dependsOn: string[] = []): DispatchNode {
  return { id, state, dependsOn };
}

test("fans out independent work but fans in only after both prerequisites are accepted", () => {
  const a = node("a", "queued");
  const b = node("b", "queued");
  const join = node("join", "queued", ["a", "b"]);
  const plan = (nodes: DispatchNode[]) => planDispatch({ nodes, maxConcurrent: 2, nowMs: 100 });
  expect(plan([a, b, join])).toEqual({
    ready: ["a", "b"],
    waiting: [{ id: "join", prerequisites: ["a", "b"] }],
    deferred: [],
  });
  expect(plan([{ ...a, state: "accepted" }, { ...b, state: "blocked" }, join]).waiting).toEqual([
    { id: "join", prerequisites: ["b"] },
  ]);
  expect(plan([{ ...a, state: "accepted" }, { ...b, state: "accepted" }, join]).ready).toEqual([
    "join",
  ]);
});

test("keeps outstanding claims in capacity and separates a queued retry from a block", () => {
  const nodes = [
    node("unconfirmed-launch", "claimed"),
    node("running", "running"),
    { ...node("retry", "queued"), notBeforeMs: 101 },
    node("next", "queued"),
    node("approval", "blocked"),
  ];
  expect(planDispatch({ nodes, maxConcurrent: 2, nowMs: 100 })).toEqual({
    ready: [],
    waiting: [],
    deferred: [
      { id: "retry", reason: "backoff" },
      { id: "next", reason: "capacity" },
    ],
  });
});

test("rejects missing, cyclic, and duplicate dependencies before dispatch", () => {
  const plan = (nodes: DispatchNode[]) => planDispatch({ nodes, maxConcurrent: 2, nowMs: 100 });
  expect(() => plan([node("a", "queued", ["unknown"])])).toThrow("Unknown");
  expect(() => plan([node("a", "queued", ["b"]), node("b", "queued", ["a"])])).toThrow("Cyclic");
  expect(() => plan([node("a", "queued"), node("a", "queued")])).toThrow("Duplicate");
});
