import { z } from "zod";

const threadId = z.string().uuid();
const descendant = z.object({
  id: threadId,
  cwd: z.string(),
  status: z.object({ type: z.literal("notLoaded") }),
  source: z.object({
    subAgent: z.object({ thread_spawn: z.object({ parent_thread_id: threadId }) }),
  }),
});
const page = z.object({
  data: z.array(descendant).max(100),
  nextCursor: z.string().min(1).max(4_096).nullable(),
});

interface InventoryPort {
  request(
    method: "thread/list",
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown>;
}

/**
 * Verify the native subtree independently of the Paseo task tree, in both
 * native archive states. Never infer ownership from title or a path match alone.
 */
export async function readCodexTaskDeletionScope(
  port: InventoryPort,
  input: { threadId: string; cwd: string },
): Promise<string[]> {
  threadId.parse(input.threadId);
  const parents = new Map<string, string>();
  for (const archived of [false, true]) {
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (let index = 0; ; index++) {
      if (index >= 8) throw new Error("Codex native task tree exceeds the inventory limit");
      const result = page.parse(
        await port.request(
          "thread/list",
          {
            ancestorThreadId: input.threadId,
            archived,
            cursor,
            limit: 100,
            // No default provider or default source filter may silently hide a child.
            modelProviders: [],
            sourceKinds: [
              "cli",
              "vscode",
              "exec",
              "appServer",
              "subAgent",
              "subAgentReview",
              "subAgentCompact",
              "subAgentThreadSpawn",
              "subAgentOther",
              "unknown",
            ],
          },
          4_000,
        ),
      );
      for (const entry of result.data) {
        if (
          !archived ||
          entry.cwd !== input.cwd ||
          entry.id === input.threadId ||
          parents.has(entry.id)
        )
          throw new Error(
            "Codex native task subtree is active or not exclusively archived in this task",
          );
        parents.set(entry.id, entry.source.subAgent.thread_spawn.parent_thread_id);
      }
      cursor = result.nextCursor;
      if (cursor === null) break;
      if (seen.has(cursor)) throw new Error("Codex native inventory repeated a page");
      seen.add(cursor);
    }
  }
  for (const id of parents.keys()) {
    const seen = new Set<string>();
    let current = id;
    while (current !== input.threadId) {
      const parent = parents.get(current);
      if (!parent || seen.has(current)) throw new Error("Codex native ancestry is incomplete");
      seen.add(current);
      current = parent;
    }
  }
  return [...parents.keys()].sort();
}
