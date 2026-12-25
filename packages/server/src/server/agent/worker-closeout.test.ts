import { expect, it } from "vitest";
import { formatFinishNotificationBody } from "./finish-subscriptions/internal/notification.js";
import { formatSubscriptionNotificationBody } from "./agent-subscriptions/internal/notification.js";
const base = {
  title: "Example",
  childAgentId: "worker",
  targetAgentId: "worker",
  reason: "finished" as const,
  lastAssistantMessage: "done",
  snapshot: { status: "closed" as const, archivedAt: null, workspaceId: "task-1" },
};
for (const format of [formatFinishNotificationBody, formatSubscriptionNotificationBody]) {
  it("separates a closed session from archive and task retirement", () => {
    const body = format({ ...base, serverId: "mini", remote: true });
    expect(body).toContain("closed, archive: not archived");
    expect(body).toContain("Workspace retirement: unverified");
    expect(body).toContain("task-1");
    expect(body).toContain("Server: mini");
    expect(format({ ...base, snapshot: null })).toContain("archive: unknown");
    expect(format({ ...base, snapshot: { ...base.snapshot, archivedAt: "2026-01-01" } })).toContain(
      "archive: archived",
    );
    expect(format({ ...base, reason: "needs permission" })).not.toContain("archive_agent");
  });
}
it("does not recommend archiving when work is still pending", () => {
  expect(formatFinishNotificationBody({ ...base, followLimit: true })).not.toContain(
    "archive_agent",
  );
  expect(formatFinishNotificationBody({ ...base, pendingWork: ["queued messages"] })).not.toContain(
    "archive_agent",
  );
});
