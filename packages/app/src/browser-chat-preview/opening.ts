import {
  getPaseoToolLeafName,
  normalizeToolName,
} from "@getpaseo/protocol/tool-name-normalization";
import type { StreamItem } from "@/types/stream";

/** Identify only the Paseo tab-opening tool. Navigation/clicks never move a card. */
export function isBrowserOpening(item: StreamItem): boolean {
  if (item.kind !== "tool_call") return false;
  const { payload } = item;
  const name = normalizeToolName(
    payload.source === "agent" ? payload.data.name : payload.data.toolName,
  );
  return (getPaseoToolLeafName(name) ?? name.replace(/^paseo_/, "")) === "browser_new_tab";
}

function readBrowserId(value: unknown, depth = 0): string | undefined {
  if (depth > 5) return undefined;
  if (typeof value === "string") {
    const id = /^Created browser tab browserId=([\w-]{1,160}) url=/.exec(value.trim())?.[1];
    if (id) return id;
    if (value.length <= 16384 && /^[{\[]/.test(value.trimStart())) {
      try {
        return readBrowserId(JSON.parse(value), depth + 1);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const block of value.slice(0, 8)) {
      const id = readBrowserId(block, depth + 1);
      if (id) return id;
    }
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.ok === false || record.isError === true || record.is_error === true) return undefined;
  if (
    record.command === "new_tab" &&
    typeof record.browserId === "string" &&
    /^[\w-]{1,160}$/.test(record.browserId)
  )
    return record.browserId;
  return (
    readBrowserId(record.structuredContent ?? record.structured_content, depth + 1) ??
    readBrowserId(record.result, depth + 1) ??
    readBrowserId(record.content, depth + 1) ??
    (record.type === "text" ? readBrowserId(record.text, depth + 1) : undefined)
  );
}

export function readOpenedBrowserId(item: StreamItem): string | undefined {
  if (item.kind !== "tool_call" || !isBrowserOpening(item)) return undefined;
  const { payload } = item;
  const data = payload.data;
  if (data.status !== "completed") return undefined;
  if (payload.source !== "agent") return readBrowserId(payload.data.result);
  const detail = payload.data.detail;
  return readBrowserId(
    detail.type === "unknown"
      ? detail.output
      : detail.type === "plain_text"
        ? detail.text
        : undefined,
  );
}
