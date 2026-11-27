import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import type { OriginalCodexHistory } from "./original-thread-history.js";

const maxBytes = 40 * 1024 * 1024;
const maxLineBytes = 256 * 1024;
const chunkBytes = 64 * 1024;
const maxMessages = 40;
const maxText = 4_000;

export async function readOriginalLegacyPage(input: {
  nativePath: string;
  nativeId: string;
  cwd: string;
  codexHome: string;
}): Promise<OriginalCodexHistory> {
  const unavailable = { state: "unavailable", reason: "bounded-history-unavailable" } as const;
  const { nativePath, nativeId, cwd, codexHome } = input;
  try {
    if (
      !constants.O_NOFOLLOW ||
      !path.isAbsolute(codexHome) ||
      (await realpath(codexHome)) !== codexHome ||
      !path.isAbsolute(nativePath) ||
      (await realpath(nativePath)) !== nativePath ||
      !path.basename(nativePath).endsWith(`-${nativeId}.jsonl`)
    )
      return unavailable;
    const relative = path.relative(codexHome, nativePath).split(path.sep);
    if (!["sessions", "archived_sessions"].includes(relative[0]) || relative.length < 2)
      return unavailable;
    const file = await open(
      nativePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()) || stat.nlink !== 1)
        return unavailable;
      if (!stat.size || stat.size > maxBytes) return unavailable;
      const buffer = Buffer.alloc(chunkBytes);
      const messages: Extract<OriginalCodexHistory, { state: "ready" }>["messages"] = [];
      let offset = 0,
        line = Buffer.alloc(0),
        skip = false,
        hasHeader = false,
        hasMore = false;
      function consume(bytes: Buffer) {
        const row = JSON.parse(bytes.toString("utf8"));
        if (!hasHeader) {
          if (
            row?.type !== "session_meta" ||
            row.payload?.id !== nativeId ||
            row.payload?.cwd !== cwd
          )
            throw new Error("Unverified Codex history header");
          hasHeader = true;
          return;
        }
        if (row?.type !== "event_msg") return;
        const { type, message, phase } = row.payload ?? {};
        if (
          typeof message !== "string" ||
          !message ||
          !["user_message", "agent_message"].includes(type)
        )
          return;
        if (type === "agent_message" && phase && phase !== "final_answer") return;
        if (messages.length === maxMessages) {
          messages.shift();
          hasMore = true;
        }
        messages.push({
          role: type === "user_message" ? "user" : "assistant",
          text: message.slice(0, maxText),
          clipped: message.length > maxText,
        });
      }
      while (offset < stat.size) {
        const { bytesRead } = await file.read(
          buffer,
          0,
          Math.min(buffer.length, stat.size - offset),
          offset,
        );
        if (!bytesRead) return unavailable;
        offset += bytesRead;
        for (let start = 0; start < bytesRead; ) {
          const candidate = buffer.indexOf(10, start);
          const newline = candidate >= 0 && candidate < bytesRead;
          const end = newline ? candidate : bytesRead;
          if (!skip && line.length + end - start <= maxLineBytes) {
            line = Buffer.concat([line, buffer.subarray(start, end)]);
          } else {
            if (!hasHeader) return unavailable;
            skip = true;
            hasMore = true;
          }
          if (newline) {
            if (!skip && line.length) consume(line);
            line = Buffer.alloc(0);
            skip = false;
          }
          start = newline ? end + 1 : end;
        }
      }
      if (!hasHeader || skip || line.length) return unavailable;
      const checkedPath = await realpath(nativePath);
      const after = await file.stat(),
        current = await lstat(nativePath);
      if (
        checkedPath !== nativePath ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        stat.size !== after.size ||
        stat.ctimeMs !== after.ctimeMs ||
        stat.mtimeMs !== after.mtimeMs
      )
        return unavailable;
      return { state: "ready", messages, hasMore };
    } finally {
      await file.close();
    }
  } catch {
    return unavailable;
  }
}
