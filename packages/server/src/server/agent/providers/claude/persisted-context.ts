import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, relative, sep } from "node:path";
import type { AgentUsage } from "../../agent-sdk-types.js";

const maxBytes = 8 * 1024 * 1024;
type Row = Record<string, unknown>;

function record(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : undefined;
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Read only one bound native transcript, without starting Claude or opening child histories. */
export async function readClaudePersistedContext(input: {
  path: string;
  projectsRoot: string;
  sessionId: string;
  model: string;
  maxTokens: number;
}): Promise<AgentUsage | undefined> {
  const root = await realpath(input.projectsRoot);
  const named = await lstat(input.path);
  if (!named.isFile()) return;
  const physical = await realpath(input.path);
  const parts = relative(root, physical).split(sep);
  if (parts.length !== 2 || parts[0] === ".." || basename(physical) !== input.sessionId + ".jsonl")
    return;
  const handle = await open(
    physical,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      stat.dev !== named.dev ||
      stat.ino !== named.ino ||
      stat.nlink !== 1 ||
      stat.size <= 0
    )
      return;
    const length = Math.min(maxBytes, stat.size);
    const offset = stat.size - length;
    const buffer = Buffer.alloc(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        length - totalRead,
        offset + totalRead,
      );
      if (!bytesRead) return;
      totalRead += bytesRead;
    }
    const after = await handle.stat();
    const current = await lstat(input.path);
    if (
      !current.isFile() ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs
    )
      return;

    const lines = buffer.toString("utf8").split("\n");
    if (offset) lines.shift();
    for (let index = lines.length - 1; index >= 0; index--) {
      let row: Row | undefined;
      try {
        row = record(JSON.parse(lines[index]!));
      } catch {
        if (lines[index]!.trim()) return; // A partial/corrupt tail cannot prove the current context.
        continue;
      }
      if (!row || row.sessionId !== input.sessionId || row.isSidechain === true) continue;
      if (row.type === "system" && row.subtype === "compact_boundary") return;
      const message = record(row.message);
      if (row.type !== "assistant" || message?.role !== "assistant") continue;
      if (message.model === "<synthetic>" || row.isApiErrorMessage === true) continue;
      // A newer response from a different model means even an older matching entry is obsolete.
      if (message.model !== input.model) return;
      const usage = record(message.usage);
      if (!usage || !validCount(usage.input_tokens) || !validCount(usage.output_tokens)) return;
      const creation = usage.cache_creation_input_tokens ?? 0;
      const cached = usage.cache_read_input_tokens ?? 0;
      if (!validCount(creation) || !validCount(cached)) return;
      const consumed = usage.input_tokens + usage.output_tokens + creation + cached;
      if (!validCount(consumed) || consumed === 0) return;
      return { contextWindowUsedTokens: consumed, contextWindowMaxTokens: input.maxTokens };
    }
  } finally {
    await handle.close();
  }
}
