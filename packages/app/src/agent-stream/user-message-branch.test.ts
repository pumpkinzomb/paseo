import { describe, expect, it } from "vitest";
import type { UserMessageItem } from "@/types/stream";
import { assertUserBranchBoundary, getUserBranchBoundary } from "./user-message-branch";

const prompt: UserMessageItem = {
  kind: "user_message",
  id: "render-id",
  messageId: "provider-id",
  clientMessageId: "canonical-id",
  text: "Original question",
  timestamp: new Date(0),
  timelineCursor: { epoch: "live-epoch", seq: 17, anchorSeq: 11 },
};

describe("strict user message branch", () => {
  it("uses the canonical ID and the current event cursor, not the render ID or anchor", () => {
    expect(getUserBranchBoundary(prompt, "live-epoch")).toEqual({
      boundaryMode: "before_user_message",
      boundaryMessageId: "canonical-id",
      boundaryCursor: { epoch: "live-epoch", seq: 17 },
    });
  });

  it("rejects missing, stale and provider-generated boundaries, without mutating the source", () => {
    expect(getUserBranchBoundary(prompt, "another-epoch")).toEqual(undefined);
    expect(getUserBranchBoundary({ ...prompt, source: "agent_tool" }, "live-epoch")).toEqual(
      undefined,
    );
    expect(
      getUserBranchBoundary(
        { ...prompt, clientMessageId: undefined, messageId: undefined },
        "live-epoch",
      ),
    ).toEqual(undefined);
    expect(prompt.text).toEqual("Original question");
  });

  it("accepts an empty first-turn prefix only when the host echoes its exact boundary", () => {
    const boundary = getUserBranchBoundary(prompt, "live-epoch")!;
    assertUserBranchBoundary(boundary, { ...boundary, itemCount: 0 });
    expect(() => assertUserBranchBoundary(boundary, { itemCount: 0 })).toThrow();
    expect(() => assertUserBranchBoundary(boundary, { ...boundary, itemCount: -1 })).toThrow();
    expect(() =>
      assertUserBranchBoundary(boundary, {
        ...boundary,
        boundaryCursor: { epoch: "live-epoch", seq: 11 },
        itemCount: 0,
      }),
    ).toThrow();
  });
});
