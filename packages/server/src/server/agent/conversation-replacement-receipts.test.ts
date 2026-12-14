import { expect, test } from "vitest";
import { ConversationReplacementReceipts } from "./conversation-replacement-receipts.js";

const source = {
  sourceAgentId: "old",
  sourceUpdatedAt: "old-revision",
  workspaceId: "workspace",
  boundaryMessageId: "message",
  boundaryEpoch: "epoch",
  boundarySeq: 1,
  contextDigest: "expected-digest",
};
const accepted = {
  agentId: "new",
  workspaceId: "workspace",
  initialPromptAccepted: true,
  contextDigest: "expected-digest",
};

test("only the issuing connection can consume a receipt, once, after an accepted replacement", () => {
  const store = new ConversationReplacementReceipts();
  const owner = {};
  const id = store.issue(owner, source);
  expect(store.consumeAccepted(id, {}, accepted)).toBeNull();
  expect(store.consumeAccepted(id, owner, { ...accepted, agentId: "old" })).toBeNull();
  expect(store.consumeAccepted(id, owner, { ...accepted, workspaceId: "other" })).toBeNull();
  expect(
    store.consumeAccepted(id, owner, { ...accepted, initialPromptAccepted: false }),
  ).toBeNull();
  expect(store.consumeAccepted(id, owner, { ...accepted, contextDigest: null })).toBeNull();
  expect(store.consumeAccepted(id, owner, accepted)).toEqual({
    ...source,
    replacementAgentId: "new",
  });
  expect(store.consumeAccepted(id, owner, accepted)).toBeNull();
});

test("a receipt expires even if creation later succeeds", () => {
  let now = 0;
  const store = new ConversationReplacementReceipts(() => now);
  const owner = {};
  const id = store.issue(owner, source);
  now += 10 * 60_000;
  expect(store.consumeAccepted(id, owner, accepted)).toBeNull();
});
