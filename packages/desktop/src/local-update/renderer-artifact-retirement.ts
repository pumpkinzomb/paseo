import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import type { RendererGeneration } from "./renderer-generation-store.js";

const physical = process.versions.electron
  ? (createRequire(__filename)("original-fs") as typeof import("node:fs")).promises
  : fs;

async function identity(dir: string) {
  const s = await physical.lstat(dir, { bigint: true });
  if (
    !s.isDirectory() ||
    s.uid !== BigInt(process.getuid!()) ||
    (s.mode & 0o777n) !== 0o700n ||
    (await physical.realpath(dir)) !== dir
  )
    throw Error("Unexpected renderer artifact path");
  return { dev: s.dev, ino: s.ino, created: s.birthtimeNs };
}

// The previous healthy generation is the rollback boundary. Never use age
// alone to decide what is safe to remove. Verify every signed artifact again.
export async function retireRendererArtifacts(
  root: string,
  previous: RendererGeneration,
  ports: {
    protectedIds(): Promise<Set<string>>;
    verify(generation: RendererGeneration): Promise<string>;
    inUse(dir: string): Promise<boolean>;
  },
) {
  if (!/^[a-f0-9]{64}$/.test(previous.renderer)) throw Error("Invalid rollback generation");
  const anchor = await identity(root);
  const rollback = await identity(path.join(root, previous.renderer));
  let removed = 0;
  for (const renderer of await physical.readdir(root)) {
    if (
      !/^[a-f0-9]{64}$/.test(renderer) ||
      renderer === previous.renderer ||
      (await ports.protectedIds()).has(renderer)
    )
      continue;
    const dir = path.join(root, renderer);
    const before = await identity(dir);
    if (before.dev !== anchor.dev || before.created >= rollback.created) continue;
    const unused = async (location: string) =>
      equal(anchor, await identity(root)) &&
      equal(before, await identity(location)) &&
      equal(rollback, await identity(path.join(root, previous.renderer))) &&
      equal((await physical.readdir(location)).sort(), ["Neko Agent.app", "approval.json"]) &&
      !(await ports.inUse(location)) &&
      !(await ports.protectedIds()).has(renderer);
    if (!(await unused(dir))) continue;
    const expected = path.join(dir, "Neko Agent.app", "Contents", "Resources", "app-dist");
    const verified = await ports.verify({ ...previous, renderer }).catch(() => null);
    if (verified !== expected || !(await unused(dir))) continue;
    const held = path.join(root, ".retiring-" + randomUUID());
    await physical.rename(dir, held);
    let safe = false;
    try {
      safe = await unused(held);
    } finally {
      if (!safe && !(await physical.readdir(root)).includes(renderer))
        await physical.rename(held, dir);
    }
    if (!safe) continue;
    await physical.rm(held, { recursive: true });
    if (++removed === 3) break;
  }
  return removed;
}
