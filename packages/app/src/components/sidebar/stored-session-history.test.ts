import { describe, expect, it } from "vitest";
import { chooseArchivedSession, mergeStoredHistoryPage } from "./stored-session-history";

describe("stored session history", () => {
  it("matches both the archived workspace and agent under the selected parent", () => {
    const entry = {
      workspaceId: "task",
      agentId: "child",
      name: "Child",
      archivedAt: "2026-12-06T00:00:00.000Z",
    };
    const session = { workspaces: new Map([["parent", { archivedSubSessions: [entry] }]]) };
    const target = { parentWorkspaceId: "parent", workspaceId: "task", agentId: "child" };
    expect(chooseArchivedSession(session, target)).toBe(entry);
    expect(
      chooseArchivedSession(session, { ...target, parentWorkspaceId: "other" }),
    ).toBeUndefined();
    expect(chooseArchivedSession(session, { ...target, workspaceId: "other" })).toBeUndefined();
    expect(chooseArchivedSession(session, { ...target, agentId: "other" })).toBeUndefined();
    expect(chooseArchivedSession(undefined, target)).toBeUndefined();
  });

  it("hydrates a stored transcript in its own page state", () => {
    const payload = {
      agentId: "child",
      direction: "tail",
      projection: "projected",
      epoch: "test",
      reset: false,
      window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
      startCursor: { seq: 1 },
      endCursor: { seq: 1 },
      entries: [
        {
          seqStart: 1,
          seqEnd: 1,
          provider: "codex",
          timestamp: "2026-12-06T00:00:00.000Z",
          item: { type: "assistant_message", text: "Historical reply" },
        },
      ],
      error: null,
      hasOlder: false,
      hasNewer: false,
    } as const satisfies Omit<Parameters<typeof mergeStoredHistoryPage>[1], "entries"> & {
      entries: readonly Parameters<typeof mergeStoredHistoryPage>[1]["entries"][number][];
    };
    const result = mergeStoredHistoryPage(undefined, { ...payload, entries: [...payload.entries] });
    expect(result.items).toEqual([
      expect.objectContaining({
        kind: "assistant_message",
        text: "Historical reply",
      }),
    ]);
    expect(result.hasOlder).toBe(false);
  });
});
