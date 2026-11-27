import { z } from "zod";

interface Client {
  request(method: string, params: unknown, timeoutMs: number): Promise<unknown>;
}

const loaded = z.object({ data: z.array(z.string().min(1)).max(16) });
const page = z.object({
  data: z
    .array(z.object({ processId: z.string().regex(/^[0-9]{1,24}$/), command: z.string() }))
    .max(16),
  nextCursor: z.string().min(1).nullable(),
});
const result = z.object({ terminated: z.boolean() }).strict();

/** No provider-wide cleanup or OS process signals. Callers prove the current
 * persisted exact thread and installed-update fence on either side of each RPC. */
export async function drainOwnedCodexBackground(
  client: Client,
  threadId: string,
  assertCurrent: () => void,
) {
  const deadline = performance.now() + 6500;
  const rpc = async (method: string, params: unknown) => {
    assertCurrent();
    const budget = Math.min(2000, Math.floor(deadline - performance.now()));
    if (budget < 1) throw Error("Background drain reached its time bound");
    const reply = await client.request(method, params, budget);
    assertCurrent();
    return reply;
  };
  const assertOnlyOwnedThread = async () => {
    // Foreign loaded IDs are never implicitly descendants or disposal targets.
    const { data } = loaded.parse(await rpc("thread/loaded/list", {}));
    if (data.length !== 1 || data[0] !== threadId)
      throw Error("Codex loaded thread ownership cannot be proved");
  };
  const read = async () => {
    await assertOnlyOwnedThread();
    const ids = new Set<string>();
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let offset = 0; offset < 4; offset++) {
      const p = page.parse(
        await rpc("thread/backgroundTerminals/list", {
          threadId,
          limit: 16,
          ...(cursor ? { cursor } : {}),
        }),
      );
      for (const entry of p.data) {
        if (ids.has(entry.processId) || ids.size >= 32)
          throw Error("Codex background inventory exceeds the exact bound");
        ids.add(entry.processId);
      }
      if (!p.nextCursor) return ids;
      if (seen.has(p.nextCursor)) throw Error("Codex background cursor repeated");
      seen.add(p.nextCursor);
      cursor = p.nextCursor;
    }
    throw Error("Codex background inventory is incomplete");
  };
  try {
    let count = 0;
    let emptyReads = 0;
    for (let pass = 0; pass < 12; pass++) {
      const entries = await read();
      const id = entries.values().next().value;
      if (!id) {
        if (++emptyReads === 2) return "ready";
        continue;
      }
      emptyReads = 0;
      if (++count > 8) return "blocked";
      // Always re-list before each stop; false alone proves nothing.
      await assertOnlyOwnedThread();
      result.parse(await rpc("thread/backgroundTerminals/terminate", { threadId, processId: id }));
    }
  } catch {
    // The result is purposefully non-identifying and never prints commands or IDs.
  }
  return "blocked";
}
