import { execFile } from "node:child_process";
import { chmod, lstat, mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { runGitCommand } from "../utils/run-git-command.js";

const exec = promisify(execFile);
const media = /(?:^|\/)docs\/.*\.(?:png|jpe?g|gif|webp|mp4|mov|webm|mp3|wav|ogg)$/i;
const minBytes = 128 * 1024;
const maxBytes = 32 * 1024 * 1024;

async function eligibleFile(file: string, size: number) {
  const info = await lstat(file);
  if (
    !info.isFile() ||
    info.size !== size ||
    info.nlink !== 1 ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o111 ||
    (await realpath(file)) !== file
  )
    return null;
  return info;
}

// Only for a newly created, unpublished task. Git remains responsible for checkout,
// filters and permissions. Clone matching media into private staging, never hard-link it.
export async function shareTaskMedia(source: string, task: string): Promise<number> {
  if (process.platform !== "darwin" || source === task) return 0;
  const { stdout, truncated } = await runGitCommand(["ls-tree", "-rlz", "HEAD"], {
    cwd: task,
    maxOutputBytes: 8 * 1024 * 1024,
  });
  if (truncated || (await lstat(source)).dev !== (await lstat(task)).dev) return 0;
  const groups = new Map<string, Map<string, number>>();
  for (const entry of stdout.split("\0")) {
    const match = /^100644 blob [a-f0-9]+ +([0-9]+)\t(.+)$/.exec(entry);
    if (!match) continue;
    const size = Number(match[1]),
      name = match[2];
    if (
      size < minBytes ||
      size > maxBytes ||
      !media.test(name) ||
      name.split("/").some((part) => !part || part === ".." || part === ".")
    )
      continue;
    const folder = dirname(name);
    const files = groups.get(folder) ?? new Map<string, number>();
    files.set(basename(name), size);
    groups.set(folder, files);
  }
  if (!groups.size) return 0;
  const scratch = await mkdtemp(join(task, ".neko-media-"));
  let shared = 0;
  try {
    for (const [folder, files] of groups) {
      const names = [...files.keys()];
      for (let i = 0; i < names.length; i += 64) {
        shared += await cloneBatch(source, task, scratch, folder, files, names.slice(i, i + 64));
      }
    }
    return shared;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function cloneBatch(
  source: string,
  task: string,
  scratch: string,
  folder: string,
  files: ReadonlyMap<string, number>,
  names: string[],
) {
  let shared = 0;
  const batch = await mkdtemp(join(scratch, "batch-"));
  const candidates = [];
  for (const name of names) {
    const from = join(source, folder, name),
      to = join(task, folder, name);
    const size = files.get(name)!;
    const before = await eligibleFile(to, size).catch(() => null);
    if (!before || !(await eligibleFile(from, size).catch(() => null))) continue;
    candidates.push({ from, to, size, before, copy: join(batch, name) });
  }
  if (!candidates.length) return 0;
  await exec("/bin/cp", ["-c", ...candidates.map((c) => c.from), batch], { timeout: 15000 });
  for (const { to, size, before, copy } of candidates) {
    const clone = await eligibleFile(copy, size);
    if (!clone || clone.ino === before.ino) continue;
    if (!(await readFile(copy)).equals(await readFile(to))) continue;
    const current = await eligibleFile(to, size);
    if (!current || current.ino !== before.ino || current.ctimeMs !== before.ctimeMs) continue;
    await chmod(copy, before.mode & 0o777);
    await rename(copy, to);
    shared += size;
  }
  return shared;
}
