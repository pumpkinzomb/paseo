import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { readFile, unlink, readdir, lstat } from "node:fs/promises";
import { OwnerMemorySnapshotSchema, type OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import { z } from "zod";
import { writePrivateFileAtomic } from "../private-files.js";

const pageSize = 64;
const pageSchema = z
  .object({
    id: z.uuid(),
    count: z.number().int().min(1).max(pageSize),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const manifestSchema = z
  .object({
    format: z.literal("neko-notebook-pages-v1"),
    revision: z.number().int().nonnegative(),
    enabled: z.boolean(),
    recoveryAfter: z.number().int().nonnegative().optional(),
    pages: z.array(pageSchema),
  })
  .strict();
type Page = z.infer<typeof pageSchema>;
type Manifest = z.infer<typeof manifestSchema>;
type Entries = OwnerMemorySnapshot["entries"];
export interface NotebookChange {
  index: number;
  kind: "remove" | "save";
}
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

async function header(file: string): Promise<Manifest | OwnerMemorySnapshot> {
  const raw = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (raw === null) return { revision: 0, enabled: true, entries: [] };
  const data: unknown = JSON.parse(raw);
  return data && typeof data === "object" && "format" in data
    ? manifestSchema.parse(data)
    : OwnerMemorySnapshotSchema.parse(data);
}

const pathFor = (file: string, page: Page) => file + ".page-" + page.id;
async function readPage(file: string, page: Page): Promise<Entries> {
  const raw = await readFile(pathFor(file, page), "utf8");
  if (digest(raw) !== page.digest) throw Error("Memory page checksum mismatch");
  const entries = OwnerMemorySnapshotSchema.shape.entries.parse(JSON.parse(raw));
  if (entries.length !== page.count) throw Error("Memory page length mismatch");
  return entries;
}

async function assemble(file: string, manifest: Manifest) {
  const { revision, enabled, recoveryAfter, pages } = manifest;
  const entries: Entries = [];
  for (let i = 0; i < pages.length; i += 8) {
    const batch = await Promise.all(pages.slice(i, i + 8).map((page) => readPage(file, page)));
    for (const group of batch) entries.push(...group);
  }
  return { revision, enabled, recoveryAfter, entries };
}

export async function loadNotebook(file: string): Promise<OwnerMemorySnapshot> {
  const head = await header(file);
  if ("entries" in head) return head;
  try {
    return await assemble(file, head);
  } catch (error) {
    // A concurrent commit may have retired a page while this reader was opening it.
    const current = await header(file);
    if (current.revision <= head.revision) throw error;
    return "entries" in current ? current : assemble(file, current);
  }
}

// Pages are immutable. Index shifts after a removal do not rewrite later pages.
async function updatePages(
  previous: Page[] | undefined,
  entries: Entries,
  change: NotebookChange | undefined,
  put: (chunk: Entries) => Promise<Page>,
) {
  if (!previous) {
    const pages: Page[] = [];
    for (let i = 0; i < entries.length; i += pageSize)
      pages.push(await put(entries.slice(i, i + pageSize)));
    return pages;
  }
  const pages = previous.slice();
  if (!change) return pages;
  let start = 0;
  for (const [i, page] of previous.entries()) {
    if (change.index < start + page.count) {
      const length = page.count - Number(change.kind === "remove");
      if (length) pages[i] = await put(entries.slice(start, start + length));
      else pages.splice(i, 1);
      return pages;
    }
    start += page.count;
  }
  if (change.kind !== "save" || change.index !== start) throw Error("Invalid memory page position");
  const last = pages.at(-1);
  if (last && last.count < pageSize)
    pages[pages.length - 1] = await put(entries.slice(start - last.count));
  else pages.push(await put(entries.slice(start)));
  return pages;
}

async function discard(file: string, pages: Page[]) {
  for (const page of pages)
    await unlink(pathFor(file, page)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT")
        process.emitWarning("Could not remove retired personal memory page");
    });
}

// Only collect old files with this notebook's exact page naming convention.
// Sweep after publication while the per-file writer lock is held.
async function sweepOrphans(file: string, keep: Set<string>) {
  const prefix = basename(file) + ".page-";
  const directory = dirname(file);
  for (const name of await readdir(directory)) {
    if (!name.startsWith(prefix)) continue;
    const id = name.slice(prefix.length);
    if (keep.has(id) || !z.uuidv4().safeParse(id).success) continue;
    const path = join(directory, name);
    const info = await lstat(path);
    if (info.isFile() && info.mtimeMs < Date.now() - 86400000) await unlink(path);
  }
}

export async function commitNotebook(
  file: string,
  snapshot: OwnerMemorySnapshot,
  change: NotebookChange | "rewrite" | undefined,
  authorize: () => boolean,
  sweep = false,
) {
  const head = await header(file);
  if (head.revision !== snapshot.revision - 1)
    throw Error("Memory changed elsewhere. Reload before editing.");
  const active = () => {
    if (!authorize()) throw Error("A native owner connection is required");
  };
  const { revision, enabled, recoveryAfter, entries } = snapshot;
  if ("entries" in head && entries.length <= pageSize) {
    active();
    await writePrivateFileAtomic(
      file,
      JSON.stringify(OwnerMemorySnapshotSchema.parse(snapshot)) + "\n",
    );
    return false;
  }
  const previous = "pages" in head ? head.pages : undefined;
  const staged: Page[] = [];
  const put = async (chunk: Entries) => {
    active();
    const raw = JSON.stringify(OwnerMemorySnapshotSchema.shape.entries.parse(chunk)) + "\n";
    const page = { id: randomUUID(), count: chunk.length, digest: digest(raw) };
    await writePrivateFileAtomic(pathFor(file, page), raw);
    staged.push(page);
    return page;
  };
  let pages: Page[];
  try {
    pages =
      change === "rewrite"
        ? await updatePages(undefined, entries, undefined, put)
        : await updatePages(previous, entries, change, put);
    const next = manifestSchema.parse({
      format: "neko-notebook-pages-v1",
      revision,
      enabled,
      recoveryAfter,
      pages,
    });
    active();
    await writePrivateFileAtomic(file, JSON.stringify(next) + "\n");
  } catch (error) {
    await discard(file, staged);
    throw error;
  }
  const keep = new Set(pages.map((page) => page.id));
  await discard(
    file,
    (previous ?? []).filter((page) => !keep.has(page.id)),
  );
  if (sweep)
    await sweepOrphans(file, keep).catch(() =>
      process.emitWarning("Could not sweep old personal memory pages"),
    );
  return true;
}
