import { test, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { createTempDir } from "../../../test-utils/temp-dir.js";
import { barrier, permissionCenter, permissionHistory } from "./permission-center.js";

test.each([
  ["No current owner grant for this target and operation", "scope"],
  ["task_scope_unavailable", "scope"],
  ["not available for delegated review", "scope"],
  ["sandbox violation", "sandbox"],
  ["index.lock: permission denied", "access"],
  ["listen EPERM: operation not permitted", "network"],
  ["Permission request denied", "review"],
  ["EADDRINUSE", undefined],
  ["test price_fallback_alert_counts_once_per_streak_and_is_owner_only ... ok", undefined],
])("classifies %s", (message, kind) => {
  expect(barrier({ status: "failed", error: { message } })).toBe(kind);
});
test("recognizes provider rejection notifications without scanning conversation text", () => {
  const message = "Codex automatic review denied the action. private data";
  expect(barrier({ type: "notification", level: "warning", message })).toBe("review");
  expect(barrier({ type: "user_message", message })).toBeUndefined();
  expect(
    barrier({ status: "completed", detail: { input: message, output: "permission denied" } }),
  ).toBeUndefined();
});
test("nested commands can fail or mask an error inside a completed tool", () => {
  const run = (exitCode: number) =>
    barrier({
      name: "paseo.run_reviewed_workspace_command",
      status: "completed",
      detail: {
        output: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                exitCode,
                output: "Error: listen EPERM: operation not permitted 127.0.0.1",
              }),
            },
          ],
        },
      },
    });
  expect(run(1)).toBe("network");
  expect(run(0)).toBe("signal");
});
test("bounded read, grouped per agent and provider, excludes retired rows and raw output", async () => {
  const home = await createTempDir("permissions-");
  const db = new DatabaseSync(join(home, "paseo.db"));
  try {
    db.exec(`CREATE TABLE timeline_rows(scope_id INTEGER, retired_by INTEGER,item_type TEXT,row TEXT);
 CREATE TABLE timeline_scopes(id INTEGER,agent_id TEXT,child_retired INTEGER);
 INSERT INTO timeline_scopes VALUES (1,'a',0),(2,'b',0),(3,'c',1);`);
    const add = db.prepare("INSERT INTO timeline_rows VALUES(?,?,?,?)");
    const entry = (provider: string) =>
      JSON.stringify({
        provider,
        timestamp: "2026-01-01T00:00:00Z",
        item: {
          type: "tool_call",
          name: "shell",
          status: "failed",
          detail: { output: "EACCES secret" },
        },
      });
    for (let i = 0; i < 66; i++) add.run(1, null, "tool_call", entry("codex"));
    add.run(1, null, "tool_call", entry("claude"));
    add.run(2, null, "tool_call", entry("codex"));
    add.run(3, null, "tool_call", entry("codex"));
    add.run(1, 1, "tool_call", entry("codex"));
    add.run(1, null, "tool_call", "invalid");
    add.run(
      1,
      null,
      "notification",
      JSON.stringify({
        provider: "codex",
        timestamp: "2026-01-02T00:00:00Z",
        item: {
          type: "notification",
          level: "warning",
          message: "Codex automatic review denied the action.",
        },
      }),
    );
  } finally {
    db.close();
  }
  const report = await permissionCenter(home, () => []);
  expect(report).toMatchObject({ scanned: 70, skipped: 1, pending: [] });
  expect(report.history).toHaveLength(4);
  expect(report.history[0].kind).toBe("review");
  expect(report.history).toContainEqual(
    expect.objectContaining({ agentId: "a", provider: "codex", count: 66 }),
  );
  expect(JSON.stringify(report)).not.toContain("secret");
  expect((await permissionHistory(home, 2)).scanned).toBe(2);
});
test("unavailable history does not hide live permissions", async () => {
  const home = await createTempDir("permissions-");
  const report = await permissionCenter(home, () => [
    {
      id: "a",
      provider: "claude",
      pendingPermissions: new Map([
        ["p", { id: "p", kind: "tool", name: "Bash", input: { text: "secret" } }],
      ]),
    },
  ]);
  expect(report).toMatchObject({
    unavailable: true,
    pending: [{ agentId: "a", requestId: "p", tool: "Bash" }],
  });
  expect(JSON.stringify(report)).not.toContain("secret");
});
