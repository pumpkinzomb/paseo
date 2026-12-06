import { describe, expect, test, vi } from "vitest";
import {
  readOriginalCodexHistory,
  type OriginalCodexHistoryPort,
} from "./original-thread-history.js";

const root = "01810000-0000-7000-8000-000000000000";
const middle = "01810000-0000-7000-8000-000000000001";
const branch = "01810000-0000-7000-8000-000000000002";
const isolatedCwd = "/fixture/isolated";
function metadata(id: string, parent: string | null, mode = "paginated", cwd = isolatedCwd) {
  return { thread: { id, forkedFromId: parent, cwd, historyMode: mode } };
}
function fixture(entries: unknown[]) {
  const request = vi
    .fn<OriginalCodexHistoryPort["request"]>()
    .mockImplementation(async () => entries.shift());
  return {
    request,
    read: () => readOriginalCodexHistory({ request }, { persistedThreadId: branch, isolatedCwd }),
  };
}

describe("original Codex Lead branch history", () => {
  test("follows native ancestry through rewinds; reads one original page and no mutating RPC", async () => {
    const f = fixture([
      metadata(branch, middle),
      metadata(middle, root),
      metadata(root, null),
      {
        data: [
          {
            item: {
              type: "userMessage",
              content: [
                { type: "text", text: "question" },
                { type: "image", url: "private" },
              ],
            },
          },
          { item: { type: "commandExecution", command: "not displayed" } },
          { item: { type: "agentMessage", text: "answer" } },
        ],
        nextCursor: "only-used-to-indicate-more",
      },
    ]);
    expect(await f.read()).toEqual({
      state: "ready",
      messages: [
        { role: "user", text: "question", clipped: false },
        { role: "assistant", text: "answer", clipped: false },
      ],
      hasMore: true,
    });
    expect(f.request.mock.calls).toEqual([
      ["thread/read", { threadId: branch, includeTurns: false }],
      ["thread/read", { threadId: middle, includeTurns: false }],
      ["thread/read", { threadId: root, includeTurns: false }],
      ["thread/items/list", { threadId: root, limit: 40, sortDirection: "asc" }],
    ]);
  });

  test.each([
    [metadata(branch, middle), metadata(root, null)],
    [metadata(branch, middle), metadata(middle, root, "paginated", "/other")],
    [metadata(branch, middle), metadata(middle, branch)],
    [{ thread: { id: branch, cwd: isolatedCwd } }],
  ])("fails closed on mismatched identity, scope, cycle or absent ancestry", async (...entries) => {
    const f = fixture(entries);
    expect(await f.read()).toEqual({ state: "unavailable", reason: "lineage-unverified" });
    expect(f.request.mock.calls.every(([method]) => method === "thread/read")).toBe(true);
  });

  test("gives honest legacy result without a full read or migration", async () => {
    const f = fixture([metadata(branch, root), metadata(root, null, "legacy")]);
    expect(await f.read()).toEqual({ state: "unavailable", reason: "bounded-history-unavailable" });
    expect(f.request).toHaveBeenCalledTimes(2);
  });

  test("does not substitute active branch and caps rendered text", async () => {
    const noHistory = fixture([metadata(branch, null)]);
    expect(await noHistory.read()).toEqual({ state: "unavailable", reason: "no-previous-branch" });
    const long = fixture([
      metadata(branch, root),
      metadata(root, null),
      {
        data: [{ item: { type: "agentMessage", text: "a".repeat(4001) } }],
      },
    ]);
    expect(await long.read()).toEqual({
      state: "ready",
      messages: [{ role: "assistant", text: "a".repeat(4000), clipped: true }],
      hasMore: false,
    });
  });
});
