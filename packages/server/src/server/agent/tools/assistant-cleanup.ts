import { lstat, opendir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isAssistantScratchDirectory } from "../../default-assistant/index.js";

// Shared assistant roots can outlive many sessions. Inventory only, never a
// worktree candidate or evidence that a file is disposable.
export async function inspectAssistantStorage(
  paseoHome: string,
  directory: string,
  signal?: AbortSignal,
) {
  const root = resolve(directory);
  if (!isAssistantScratchDirectory({ paseoHome, directory: root })) return;
  const groups = new Map<string, { files: number; bytes: number; latestMtimeMs: number }>();
  const deadline = Date.now() + 3000;
  let remaining = 25000;
  let partial = false;
  let skipped = 0;

  async function walk(path: string, parts: string[], device: number): Promise<void> {
    try {
      if ((await realpath(path)) !== path) {
        skipped++;
        return;
      }
      const git = await lstat(join(path, ".git")).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      });
      if (git) {
        skipped++;
        return;
      }
      for await (const entry of await opendir(path)) {
        signal?.throwIfAborted();
        if (--remaining < 0 || Date.now() > deadline) {
          partial = true;
          return;
        }
        if (entry.name === ".paseo-task-artifacts" || entry.isSymbolicLink()) {
          skipped++;
          continue;
        }
        const child = join(path, entry.name);
        const stat = await lstat(child).catch(() => null);
        if (!stat) {
          partial = true;
          continue;
        }
        if (stat.dev !== device) {
          skipped++;
          continue;
        }
        if (stat.isDirectory() && parts.length < 24) {
          await walk(child, [...parts, entry.name], device);
        } else if (stat.isFile() && stat.nlink === 1) {
          const name = parts.slice(0, 2).join("/") || ".";
          const group = groups.get(name) ?? { files: 0, bytes: 0, latestMtimeMs: 0 };
          group.files++;
          group.bytes += stat.blocks * 512;
          group.latestMtimeMs = Math.max(group.latestMtimeMs, Math.floor(stat.mtimeMs));
          groups.set(name, group);
        } else {
          skipped++;
        }
      }
    } catch {
      signal?.throwIfAborted();
      partial = true;
    }
  }
  signal?.throwIfAborted();
  const stat = await lstat(root).catch(() => null);
  if (stat?.isDirectory()) await walk(root, [], stat.dev);
  else partial = true;
  const sorted = [...groups].sort((a, b) => b[1].bytes - a[1].bytes);
  return {
    reviewOnly: true as const,
    partial,
    skipped,
    bytes: sorted.reduce((sum, [, group]) => sum + group.bytes, 0),
    omittedGroups: Math.max(0, sorted.length - 12),
    groups: sorted.slice(0, 12).map(([relativeDirectory, group]) => ({
      relativeDirectory,
      files: group.files,
      bytes: group.bytes,
      latestMtimeMs: group.latestMtimeMs,
    })),
  };
}
