import { expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { openDot, clearDot, dotRoute } from "./dot-link.js";
import { storeDot } from "./dot-events.js";

test("private endpoint isolates profiles, refuses browser origins and clears only its own link", async () => {
  const tmp = await createTempDir("neko-link-");
  const left = join(tmp, "a"),
    right = join(tmp, "b");
  const a = await openDot(left),
    b = await openDot(right);
  try {
    const code = (home: string) => readFile(join(home, "external-agents-v1", "dot-pair"), "utf8");
    expect(await code(left)).not.toEqual(await code(right));
    const call = (url: string, headers: Record<string, string> = {}) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      });
    expect((await call(a.url, { origin: "https://example.com" })).status).toBe(404);
    expect((await call(new URL("/mcp", a.url).href)).status).toBe(404);
    const result = await (await call(a.url)).text();
    expect(result).toContain("reply_to_neko");
    expect(result).not.toContain(await code(left));
    for (const home of [left, right])
      storeDot(home, (db) =>
        db
          .prepare("INSERT INTO subscription VALUES(?,?,?,?,?)")
          .run("id", "https://chatgpt.com/event", "fake", Date.now() + 60000, Date.now()),
      );
    a.close();
    await clearDot(left);
    expect(await dotRoute(left)).toBeUndefined();
    expect(await dotRoute(right)).toBeDefined();
    await expect(code(left)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    a.close();
    b.close();
    await removeTempDir(tmp);
  }
});
