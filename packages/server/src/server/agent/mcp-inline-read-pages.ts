import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { PaseoToolDefinition } from "./tools/types.js";

const WIRE_BYTES = 12 * 1024;
// The same escaped JSON fragment travels in text and structuredContent.
// Reserve 1 KiB for both headers, tool name and continuation metadata.
const CHUNK_BYTES = (WIRE_BYTES - 1024) / 2;
const ENTRY_BYTES = 512 * 1024;
const CACHE_BYTES = 4 * 1024 * 1024;
const ENTRY_COUNT = 32;
const IDLE_MS = 2 * 60 * 1000;
const MAX_AGE_MS = 10 * 60 * 1000;

export function fitsInlineRead(result: unknown): boolean {
  return Buffer.byteLength(JSON.stringify(result)) <= WIRE_BYTES;
}
export const INLINE_PAGE_TOOL = "read_paseo_result_page";

interface Entry {
  caller: string;
  sourceTool: string;
  chunks: string[];
  bytes: number;
  expiresAt: number;
  deadline: number;
  highestPage: number;
}

export function isInlineOrchestrationRead(tool: PaseoToolDefinition | undefined): boolean {
  return (
    // Remote file pagination must recheck the grant at the destination for every page.
    tool?.name !== "inspect_workspace_files" &&
    tool?.group === "orchestration" &&
    (tool.permission === "daemon.read" || tool.permission === "workspace.read")
  );
}

function pageFailure(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function splitJsonText(text: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  let position = 0;
  let bytes = 0;
  for (const character of text) {
    const escapedBytes = Buffer.byteLength(JSON.stringify(character)) - 2;
    if (bytes + escapedBytes > CHUNK_BYTES) {
      chunks.push(text.slice(start, position));
      start = position;
      bytes = 0;
    }
    bytes += escapedBytes;
    position += character.length;
  }
  chunks.push(text.slice(start));
  return chunks;
}

// Per daemon, short-lived and memory only. No paths or on-disk spooling.
export class McpInlineReadPages {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  constructor(private readonly now: () => number = Date.now) {}

  private remove(resultId: string) {
    const entry = this.entries.get(resultId);
    if (entry) this.bytes -= entry.bytes;
    this.entries.delete(resultId);
  }

  private expire() {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= this.now()) this.remove(id);
    }
  }

  format(caller: string, sourceTool: string, result: CallToolResult): CallToolResult {
    if (result.isError || result.content.some(({ type }) => type !== "text")) return result;
    if (fitsInlineRead(result)) return result;
    const json = JSON.stringify(result.structuredContent ?? result.content);
    const payloadBytes = Buffer.byteLength(json);
    if (payloadBytes > ENTRY_BYTES) {
      return pageFailure(
        "The read result exceeds the inline continuation limit. Query a specific ID or narrow the tool's filters or limit.",
      );
    }
    const chunks = splitJsonText(json);
    // Charge for UTF-16 storage and per-chunk bookkeeping as well as payload.
    const bytes = Math.max(payloadBytes, json.length * 2) + chunks.length * 128;
    const resultId = randomUUID();
    this.expire();
    while (this.entries.size >= ENTRY_COUNT || this.bytes + bytes > CACHE_BYTES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
    const now = this.now();
    this.entries.set(resultId, {
      caller,
      sourceTool,
      chunks,
      bytes,
      expiresAt: now + IDLE_MS,
      deadline: now + MAX_AGE_MS,
      highestPage: 1,
    });
    this.bytes += bytes;
    return this.read(caller, resultId, 1, () => true);
  }

  read(
    caller: string,
    resultId: string,
    page: number,
    available: (tool: string) => boolean,
  ): CallToolResult {
    this.expire();
    const entry = this.entries.get(resultId);
    const chunk = entry?.chunks[page - 1];
    if (!entry || entry.caller !== caller || !available(entry.sourceTool) || chunk === undefined) {
      return pageFailure(
        "Read page unavailable. Repeat the original read tool with narrower filters.",
      );
    }
    // Keep progressing readers ahead of abandoned results when the cache fills.
    // Replays and rejected requests cannot prolong a snapshot.
    if (page > entry.highestPage) {
      entry.highestPage = page;
      entry.expiresAt = Math.min(entry.deadline, this.now() + IDLE_MS);
      this.entries.delete(resultId);
      this.entries.set(resultId, entry);
    }
    const nextPage = page < entry.chunks.length ? page + 1 : undefined;
    const header =
      nextPage === undefined
        ? "Final inline read page."
        : `Continue with read_paseo_result_page(resultId="${resultId}", page=${nextPage}).`;
    return {
      content: [
        {
          type: "text",
          text: `${entry.sourceTool} JSON page ${page}/${entry.chunks.length}. ${header}\n\n${chunk}`,
        },
      ],
      structuredContent: {
        resultId,
        sourceTool: entry.sourceTool,
        body: chunk,
        page,
        pageCount: entry.chunks.length,
        ...(nextPage === undefined ? {} : { nextPage }),
      },
    };
  }
}
