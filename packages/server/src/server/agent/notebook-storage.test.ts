import { join } from "node:path";
import { readFile, writeFile, readdir, stat, utimes } from "node:fs/promises";
import { test, expect } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { OwnerMemory } from "./owner-memory.js";
import { commitNotebook, loadNotebook } from "./notebook-storage.js";

async function fixture(count = 1024) {
  const home = await createTempDir("memory-storage-");
  const file = join(home, "personal-memory-v1.json");
  const entries = Array.from({ length: count }, (_, i) => ({
    key: "note " + i,
    text: "line " + i + " " + "한글".repeat(150),
    source: { kind: "settings" as const },
    updatedAt: "2026-01-01T00:00:00.000Z",
  }));
  const original = JSON.stringify({ entries, enabled: true, revision: 3, recoveryAfter: 0 });
  await writeFile(file, original, { mode: 0o600 });
  const pages = async () => (await readdir(home)).filter((name) => name.includes(".page-")).sort();
  return { store: new OwnerMemory(home), file, home, entries, original, pages };
}
const ok = () => true;
test("large notebook changes one page, keeps ordering on removal, and toggles only its header", async () => {
  const { store, home, file, entries, original, pages } = await fixture();
  expect((await store.read()).entries).toEqual(entries);
  expect(await readFile(file, "utf8")).toEqual(original);
  await store.apply({ kind: "save", key: "note 21", text: "First edit" }, ok);
  const first = await pages();
  expect(first).toHaveLength(16);
  await store.apply({ kind: "save", key: "NOTE 21", text: "Second edit" }, ok);
  const second = await pages();
  const changed = second.filter((name) => !first.includes(name));
  expect(changed).toHaveLength(1);
  expect(second).toHaveLength(first.length);
  const page = await stat(join(home, changed[0]!));
  if (process.platform !== "win32") expect(page.mode & 0o777).toBe(0o600);
  const bytes = page.size + (await stat(file)).size;
  expect(bytes).toBeLessThan(Buffer.byteLength(original) / 10);
  console.log("notebook bytes, full and incremental", Buffer.byteLength(original), bytes);
  await store.apply({ kind: "toggle", enabled: false }, ok);
  expect(await pages()).toEqual(second);
  await store.apply({ kind: "toggle", enabled: true }, ok);
  await store.apply({ kind: "remove", key: "note 21" }, ok);
  expect((await pages()).filter((name) => !second.includes(name))).toHaveLength(1);
  expect((await new OwnerMemory(home).read()).entries).toEqual(entries.filter((_, i) => i !== 21));
});
test("cancelled migration leaves the original intact and cleans up staged pages", async () => {
  const { file, original, pages } = await fixture(140);
  const data = await loadNotebook(file);
  let calls = 0;
  await expect(
    commitNotebook(file, { ...data, revision: 4 }, undefined, () => ++calls < 3),
  ).rejects.toThrow(/owner/);
  expect(await readFile(file, "utf8")).toBe(original);
  expect(await pages()).toEqual([]);
});
test("stale writer reloads and cannot overwrite committed changes, corrupt pages never become empty notes", async () => {
  const { store, file, home, pages } = await fixture(64);
  const other = new OwnerMemory(home);
  await other.read();
  await store.apply({ kind: "save", key: "Added", text: "new choice" }, ok);
  await expect(other.apply({ kind: "remove", key: "note 0" }, ok)).rejects.toThrow(
    /changed elsewhere/,
  );
  expect((await other.read()).entries).toHaveLength(65);
  await other.apply({ kind: "remove", key: "Added" }, ok);
  expect(await pages()).toHaveLength(1);
  const header = await readFile(file, "utf8");
  await writeFile(join(home, (await pages())[0]!), "[]");
  await expect(new OwnerMemory(home).read()).rejects.toThrow(/checksum/);
  expect(await readFile(file, "utf8")).toBe(header);
});

test("after restart, clean abandoned old pages but retain live pages and unrelated files", async () => {
  const { home, file, store, pages } = await fixture(66);
  await store.apply({ kind: "save", key: "Added", text: "one" }, ok);
  const orphan = file + ".page-52b593b0-b611-4504-8357-6674e84bb202";
  const unrelated = file + ".page-extra";
  for (const name of [orphan, unrelated, ...(await pages()).map((page) => join(home, page))]) {
    if (name === orphan || name === unrelated) await writeFile(name, "test");
    await utimes(name, 1, 1);
  }
  await new OwnerMemory(home).apply({ kind: "toggle", enabled: false }, ok);
  await expect(stat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(unrelated, "utf8")).toBe("test");
  expect((await loadNotebook(file)).entries).toHaveLength(67);
});

const legacy = (term: string) => ({
  key: "Topic · " + term,
  text: "Recurring conversation topic: " + term + ".",
  source: { kind: "conversation" as const, agentId: "a" },
  updatedAt: "2026-01-01T00:00:00Z",
});
test("cold load removes only generated keyword templates on disk and preserves the old recovery boundary", async () => {
  const { home, file, store, entries } = await fixture(1);
  const note = legacy("terrain");
  const edited = { ...legacy("camera"), text: "Use a low horizon." };
  const manual = { ...legacy("manual"), source: { kind: "settings" } };
  const keep = [...entries, edited, manual];
  await writeFile(file, JSON.stringify({ enabled: true, revision: 7, entries: [note, ...keep] }));
  const before = Date.parse((await store.lastChangedAt())!);
  const reads = await Promise.all([store.read(), new OwnerMemory(home).read()]);
  for (const read of reads)
    expect(read).toMatchObject({ revision: 8, entries: keep, recoveryAfter: before });
  expect(JSON.parse(await readFile(file, "utf8")).entries).toEqual(keep);
  expect((await new OwnerMemory(home).read()).revision).toBe(8);
});
test("removes old topic pages, retains disabled state and never leaves stale page entries", async () => {
  const { file, entries, store, pages, home } = await fixture(130);
  const topic = { ...legacy("지형"), text: "여러 차례 대화한 주제는 ‘지형’입니다." };
  await commitNotebook(
    file,
    {
      enabled: false,
      revision: 4,
      recoveryAfter: 17,
      entries: [topic, ...entries, legacy("blue")],
    },
    undefined,
    ok,
  );
  const old = await pages();
  expect(old.length).toBeGreaterThan(1);
  expect(await store.read()).toMatchObject({
    revision: 5,
    recoveryAfter: 17,
    enabled: false,
    entries,
  });
  expect((await loadNotebook(file)).entries).toEqual(entries);
  for (const name of await pages()) expect(old).not.toContain(name);
  await store.apply({ kind: "toggle", enabled: true, revision: 5 }, ok);
  expect((await new OwnerMemory(home).read()).entries).toEqual(entries);
});
