import type { CallToolResult } from "@modelcontextprotocol/server";
import { expect, test } from "vitest";
import { McpInlineReadPages } from "./mcp-inline-read-pages.js";

const entries = Array.from({ length: 100 }, (_, i) => ({
  id: i,
  title: '작업 🐈‍⬛ "네코", example; \\'.repeat(11),
}));
const result: CallToolResult = {
  structuredContent: { entries },
  content: [{ type: "text", text: JSON.stringify({ entries }, null, 2) }],
};

function textChunk(response: CallToolResult) {
  const item = response.content[0];
  if (item.type !== "text") throw Error("Missing inline text");
  return item.text.slice(item.text.indexOf("\n\n") + 2);
}

test("full oversized cleanup results fit bounded UTF-8 pages and round trip without a file", () => {
  const pages = new McpInlineReadPages();
  let page = pages.format("lead-a", "inspect_workspace_cleanup", result);
  let json = "";
  for (let index = 0; index < 100; index++) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(12 * 1024);
    expect(page.structuredContent?.body).toBe(textChunk(page));
    json += textChunk(page);
    if (!page.structuredContent?.nextPage) break;
    page = pages.read(
      "lead-a",
      page.structuredContent.resultId as string,
      page.structuredContent.nextPage as number,
      (name) => name === "inspect_workspace_cleanup",
    );
    expect(page.isError).not.toBe(true);
  }
  expect(JSON.parse(json)).toEqual(result.structuredContent);
});

test("continuation cannot be read by another caller, after tool revocation, or after expiry", () => {
  let now = 0;
  const pages = new McpInlineReadPages(() => now);
  const first = pages.format("lead-a", "get_agent_activity", result);
  const id = first.structuredContent!.resultId as string;
  expect(pages.read("lead-a", id, 2, () => true).isError).not.toBe(true);
  expect(pages.read("lead-b", id, 2, () => true).isError).toBe(true);
  expect(pages.read("lead-a", id, 2, () => false).isError).toBe(true);
  expect(pages.read("lead-a", id, 10000, () => true).isError).toBe(true);
  now = 120000;
  expect(pages.read("lead-a", id, 2, () => true).isError).toBe(true);
});

test("small results, errors and nontext attachments keep their existing contracts", () => {
  const pages = new McpInlineReadPages();
  const short = { content: [{ type: "text" as const, text: "ok" }] };
  const error = { ...result, isError: true };
  const attachment = {
    ...result,
    content: [{ type: "image" as const, data: "fake", mimeType: "image/png" }],
  };
  for (const original of [short, error, attachment]) {
    expect(pages.format("a", "list_agents", original)).toBe(original);
  }
  expect(
    pages.format("a", "list_agents", { content: [{ type: "text", text: "x".repeat(600000) }] })
      .isError,
  ).toBe(true);
});

test("unread old snapshots are evicted at the cache limit", () => {
  const pages = new McpInlineReadPages();
  const first = pages.format("lead-a", "list_agents", result);
  for (let i = 0; i < 32; i++) pages.format("lead-a", "list_agents", result);
  expect(
    pages.read("lead-a", first.structuredContent!.resultId as string, 2, () => true).isError,
  ).toBe(true);
});

test.each(["capture_terminal", "list_providers", "list_models"])(
  "structured page body preserves %s across all pages",
  (tool) => {
    const pages = new McpInlineReadPages();
    const data = { [tool === "capture_terminal" ? "lines" : tool.slice(5)]: entries };
    let page = pages.format("caller", tool, { structuredContent: data, content: [] });
    let json = "";
    for (let index = 1; index <= 100; index++) {
      const meta = page.structuredContent!;
      expect(meta.page).toBe(index);
      expect(meta.body).toBe(textChunk(page));
      json += meta.body;
      if (!meta.nextPage) break;
      page = pages.read(
        "caller",
        meta.resultId as string,
        meta.nextPage as number,
        (name) => name === tool,
      );
    }
    expect(JSON.parse(json)).toEqual(data);
  },
);

test("active pages extend only on progress and stop at a hard deadline", () => {
  let now = 0;
  const pages = new McpInlineReadPages(() => now);
  const start = () =>
    pages.format("a", "capture_terminal", {
      content: [],
      structuredContent: { lines: ["a".repeat(110000)] },
    }).structuredContent!.resultId as string;
  const id = start(),
    replay = start();
  const read = (key: string, n: number) => pages.read("a", key, n, () => true);
  for (let i = 1; i <= 5; i++) {
    now = i * 110000;
    expect(read(id, i + 1).isError).not.toBe(true);
    if (i === 1) expect(read(replay, 1).isError).not.toBe(true);
    if (i === 2) expect(read(replay, 2).isError).toBe(true);
  }
  now = 600000;
  expect(read(id, 7).isError).toBe(true);
});

test("page cache evicts inactive results ahead of progressing readers", () => {
  const pages = new McpInlineReadPages();
  const start = () =>
    pages.format("a", "list_providers", result).structuredContent!.resultId as string;
  const active = start(),
    idle = start();
  for (let i = 2; i < 32; i++) start();
  expect(pages.read("a", active, 2, () => true).isError).not.toBe(true);
  start();
  expect(pages.read("a", active, 3, () => true).isError).not.toBe(true);
  expect(pages.read("a", idle, 2, () => true).isError).toBe(true);
});
