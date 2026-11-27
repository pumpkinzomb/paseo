import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { readCodexTaskDeletionScope } from "./native-task-deletion-scope.js";

const root = randomUUID();
const child = randomUUID();
const grandchild = randomUUID();
const cwd = "/work/task";
function row(id: string, parentId: string, rootPath = cwd) {
  return {
    id,
    cwd: rootPath,
    status: { type: "notLoaded" },
    source: { subAgent: { thread_spawn: { parent_thread_id: parentId } } },
  };
}

test("proves archived descendants across pages independently of their ordering", async () => {
  const request = vi.fn(async (_: string, params: Record<string, unknown>) => {
    expect(params.ancestorThreadId).toBe(root);
    expect(params.modelProviders).toEqual([]);
    if (!params.archived) return { data: [], nextCursor: null };
    if (!params.cursor) return { data: [row(grandchild, child)], nextCursor: "second" };
    return { data: [row(child, root)], nextCursor: null };
  });
  await expect(readCodexTaskDeletionScope({ request }, { threadId: root, cwd })).resolves.toEqual(
    [child, grandchild].sort(),
  );
  expect(request).toHaveBeenCalledTimes(3);
});

test.each([
  [row(child, root), false],
  [row(child, root, "/work/other"), true],
  [row(grandchild, child), true],
])(
  "retains a task if its native tree is active, foreign, or incomplete",
  async (entry, archived) => {
    const request = vi.fn(async (_: string, params: Record<string, unknown>) => ({
      data: params.archived === archived ? [entry] : [],
      nextCursor: null,
    }));
    await expect(
      readCodexTaskDeletionScope({ request }, { threadId: root, cwd }),
    ).rejects.toThrow();
  },
);
