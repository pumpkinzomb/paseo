import { expect, it, vi } from "vitest";
import { AnswerRerollPreviews } from "./answer-reroll-previews.js";

const binding = {
  agentId: "agent",
  messageId: "answer",
  version: "epoch:4",
  model: "model",
  provider: "mock-native-provider",
  nativeId: "original-native-session",
  session: {},
};
const answer = (text: string) => ({ text, model: binding.model });
it("binds a generated answer to the exact owner, session, timeline and single selection", async () => {
  const owner = {},
    other = {};
  const store = new AnswerRerollPreviews();
  const draft = await store.preview(owner, binding, async () => answer("new answer"));
  const selection = { ...binding, token: draft.token };
  for (const [source, attempt] of [
    [other, selection],
    [owner, { ...selection, agentId: "other" }],
    [owner, { ...selection, messageId: "other" }],
    [owner, { ...selection, version: "epoch:5" }],
    [owner, { ...selection, provider: "different-provider" }],
    [owner, { ...selection, nativeId: "different-native-session" }],
    [owner, { ...selection, session: {} }],
    [owner, { ...selection, model: "different-model" }],
  ] as const)
    expect(() => store.consume(source, attempt)).toThrow(/changed/);
  expect(store.consume(owner, selection)).toEqual(answer("new answer"));
  expect(() => store.consume(owner, selection)).toThrow(/expired/);
});
it("rejects concurrent generation and expires an unselected draft", async () => {
  const owner = {};
  let now = 10;
  const store = new AnswerRerollPreviews(() => now);
  let finish!: (value: ReturnType<typeof answer>) => void;
  const pending = store.preview(
    owner,
    binding,
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await expect(store.preview(owner, binding, async () => answer("second"))).rejects.toThrow(
    /progress/,
  );
  finish(answer("first"));
  const draft = await pending;
  now += 600_001;
  expect(() => store.consume(owner, { ...binding, token: draft.token })).toThrow(/expired/);
});

it("retires only expired native drafts and transfers an accepted branch to the selector", async () => {
  const owner = {};
  let now = 10;
  const store = new AnswerRerollPreviews(() => now);
  const discard = vi.fn(async () => {});
  const nativeCandidate = { discard, adopt: vi.fn(async () => {}) };
  const generate = async () => ({ ...answer("native"), nativeCandidate });
  const stale = await store.preview(owner, binding, generate);
  now += 600_001;
  expect(() => store.consume(owner, { ...binding, token: stale.token })).toThrow(/expired/);
  await Promise.resolve();
  expect(discard).toHaveBeenCalledOnce();
  const next = await store.preview(owner, binding, generate);
  expect(store.consume(owner, { ...binding, token: next.token }).nativeCandidate).toBe(
    nativeCandidate,
  );
  await Promise.resolve();
  expect(discard).toHaveBeenCalledOnce();
  expect(nativeCandidate.adopt).not.toHaveBeenCalled();
});
