import { z } from "zod";
import { readOriginalLegacyPage } from "./original-thread-legacy.js";

const maxLineage = 8;
const pageSize = 40;
const maxText = 4_000;
const threadId = z.string().uuid();
const readMetadata = z.object({
  thread: z.object({
    id: threadId,
    forkedFromId: threadId.nullable(),
    cwd: z.string().min(1),
    path: z.string().nullable().optional(),
    historyMode: z.enum(["legacy", "paginated"]).optional(),
  }),
});
const firstPage = z.object({
  data: z.array(z.object({ item: z.unknown() })).max(pageSize),
  nextCursor: z.string().max(2048).nullable().optional(),
});
const userMessage = z.object({
  type: z.literal("userMessage"),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});
const assistantMessage = z.object({ type: z.literal("agentMessage"), text: z.string() });

type HistoricalRead =
  | { threadId: string; includeTurns: false }
  | { threadId: string; limit: number; sortDirection: "asc" };
export interface OriginalCodexHistoryPort {
  request(method: "thread/read" | "thread/items/list", params: HistoricalRead): Promise<unknown>;
}

export type OriginalCodexHistory =
  | {
      state: "ready";
      messages: Array<{ role: "user" | "assistant"; text: string; clipped: boolean }>;
      hasMore: boolean;
    }
  | {
      state: "unavailable";
      reason:
        | "lineage-unverified"
        | "no-previous-branch"
        | "bounded-history-unavailable"
        | "read-failed";
    };

/**
 * Read the oldest verified ancestor accessible in an already pinned Codex Lead home.
 * The starting handle and cwd must come from the server's persisted source-agent
 * record, never unchecked UI input. This adapter does not open or resume a session.
 */
export async function readOriginalCodexHistory(
  port: OriginalCodexHistoryPort,
  source: {
    persistedThreadId: string;
    isolatedCwd: string;
    isolatedCodexHome?: string;
    allowSourceRoot?: boolean;
  },
): Promise<OriginalCodexHistory> {
  let current = source.persistedThreadId;
  const seen = new Set<string>();
  let original: z.infer<typeof readMetadata>["thread"] | undefined;

  for (let depth = 0; depth < maxLineage; depth += 1) {
    if (!threadId.safeParse(current).success || seen.has(current)) {
      return { state: "unavailable", reason: "lineage-unverified" };
    }
    seen.add(current);
    try {
      const { thread } = readMetadata.parse(
        await port.request("thread/read", {
          threadId: current,
          includeTurns: false,
        }),
      );
      if (thread.id !== current || thread.cwd !== source.isolatedCwd) {
        return { state: "unavailable", reason: "lineage-unverified" };
      }
      if (thread.forkedFromId === null) {
        original = thread;
        break;
      }
      current = thread.forkedFromId;
    } catch {
      return { state: "unavailable", reason: "lineage-unverified" };
    }
  }
  if (!original) return { state: "unavailable", reason: "lineage-unverified" };
  if (original.id === source.persistedThreadId && !source.allowSourceRoot) {
    return { state: "unavailable", reason: "no-previous-branch" };
  }
  if (original.historyMode !== "paginated") {
    if (!source.isolatedCodexHome || !original.path) {
      return { state: "unavailable", reason: "bounded-history-unavailable" };
    }
    return readOriginalLegacyPage({
      nativePath: original.path,
      nativeId: original.id,
      cwd: source.isolatedCwd,
      codexHome: source.isolatedCodexHome,
    });
  }
  try {
    const page = firstPage.parse(
      await port.request("thread/items/list", {
        threadId: original.id,
        limit: pageSize,
        sortDirection: "asc",
      }),
    );
    const messages: Extract<OriginalCodexHistory, { state: "ready" }>["messages"] = [];
    for (const { item } of page.data) {
      const assistant = assistantMessage.safeParse(item);
      const user = userMessage.safeParse(item);
      const chunks = assistant.success
        ? [assistant.data.text]
        : user.success
          ? user.data.content
              .filter((entry) => entry.type === "text")
              .map((entry) => entry.text ?? "")
          : [];
      const text = chunks.join("\n");
      if (text.length)
        messages.push({
          role: assistant.success ? "assistant" : "user",
          text: text.slice(0, maxText),
          clipped: text.length > maxText,
        });
    }
    return { state: "ready", messages, hasMore: Boolean(page.nextCursor) };
  } catch {
    return { state: "unavailable", reason: "read-failed" };
  }
}
