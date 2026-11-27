import { beforeEach, expect, test, vi } from "vitest";
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "./workspace-registry.js";
import { assertManagedTaskRuntimeReady } from "./task-runtime-dependency-gate.js";

const bound = vi.hoisted(() => vi.fn());
vi.mock("./workspace-managed-dependencies.js", () => ({
  readBoundPreparedTaskDependencyReceipt: bound,
}));

const task = {
  workspaceId: "managed-fixture",
  cwd: "/private/project/task-fixture",
  workspacePurpose: "task",
  isPaseoOwnedWorktree: true,
} as PersistedWorkspaceRecord;
const prepared = {
  ...task,
  managedDependencyPreparation: { state: "prepared" },
} as PersistedWorkspaceRecord;
function registry(record: PersistedWorkspaceRecord): WorkspaceRegistry {
  return { get: vi.fn(async () => record) } as unknown as WorkspaceRegistry;
}

beforeEach(() => bound.mockReset());

test("a normal workspace retains plain script use; missing managed preparation reports Setup before dispatch", async () => {
  await expect(
    assertManagedTaskRuntimeReady(
      registry({ ...task, isPaseoOwnedWorktree: false }),
      "host",
      task.workspaceId,
      "typecheck",
    ),
  ).resolves.toBeUndefined();
  await expect(
    assertManagedTaskRuntimeReady(registry(task), "host", task.workspaceId, "typecheck"),
  ).rejects.toThrow(/Setup has not completed.*original failure/);
  expect(bound).not.toHaveBeenCalled();
});

test.each([
  ["Managed task frozen dependency inputs changed", /package or lock inputs changed/],
  [
    "Dependency route changed or is linked outside its ownership",
    /dependency path is linked, foreign/,
  ],
  [
    "Tool is unavailable inside the managed task; ancestor PATH fallback is refused",
    /required compiler or tool/,
  ],
  [
    "Task-owned Paseo declarations are missing or linked",
    /Build protocol, client and server declarations inside this task/,
  ],
  ["opaque subprocess control token XYZ", /See Setup for the original preparation result/],
])("managed runtime gives only safe actionable categories for %s", async (cause, expected) => {
  bound.mockRejectedValueOnce(Error(cause));
  const run = assertManagedTaskRuntimeReady(
    registry(prepared),
    "host",
    task.workspaceId,
    "typecheck",
  );
  await expect(run).rejects.toThrow(expected);
  await expect(run).rejects.not.toThrow(/control token XYZ/);
});
