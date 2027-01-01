import { retireRendererArtifacts } from "./renderer-artifact-retirement.js";
import { mkdir, readdir, writeFile, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createRendererGenerationStore } from "./renderer-generation-store.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const baseRuntime = "a".repeat(64);
const first = { baseRuntime, renderer: "b".repeat(64) };
const second = { baseRuntime, renderer: "c".repeat(64) };
async function fixture() {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "neko-renderer-state-"));
  roots.push(root);
  const verifyRenderer = vi.fn(async (item: typeof first) => path.join(root, item.renderer));
  const open = () => createRendererGenerationStore(root, { verifyRenderer });
  return { root, open, verifyRenderer };
}

it("keeps the previous UI until the new generation is verified and marked ready", async () => {
  const f = await fixture();
  const stage = await f.open();
  expect(await stage.stage(first, baseRuntime)).toBe(true);
  const boot = await (await f.open()).selectForBoot(async () => baseRuntime);
  expect(boot.directory).toBe(path.join(f.root, first.renderer));
  expect(await boot.markReady()).toBe(true);
  expect(await boot.markReady()).toBe(false);
  expect(await stage.stage(second, baseRuntime)).toBe(true);
  expect((await (await f.open()).selectForBoot(async () => baseRuntime)).directory).toBe(
    path.join(f.root, second.renderer),
  );
  // An interrupted boot rolls back once and old callbacks cannot approve it.
  expect((await (await f.open()).selectForBoot(async () => baseRuntime)).directory).toBe(
    path.join(f.root, first.renderer),
  );
});

it("rejects different runtimes and revalidates a candidate before serving a path", async () => {
  const f = await fixture();
  const stage = await f.open();
  expect(await stage.stage(first, "d".repeat(64))).toBe(false);
  expect(f.verifyRenderer).not.toHaveBeenCalled();
  expect(await stage.stage(first, baseRuntime)).toBe(true);
  f.verifyRenderer.mockRejectedValueOnce(new Error("Not signed anymore"));
  expect((await (await f.open()).selectForBoot(async () => baseRuntime)).directory).toBeNull();
  expect((await (await f.open()).selectForBoot(async () => baseRuntime)).directory).toBeNull();
  expect(f.verifyRenderer).toHaveBeenCalledTimes(2);
});

it("does not read a symlink as the active generation pointer", async () => {
  const f = await fixture();
  await symlink("/dev/null", path.join(f.root, "renderer-generation-v1.json"));
  await expect((await f.open()).selectForBoot(async () => baseRuntime)).rejects.toThrow();
  expect(f.verifyRenderer).not.toHaveBeenCalled();
});

it("does not hash the installed runtime on a fresh UI store", async () => {
  const f = await fixture();
  const readRuntime = vi.fn(async () => baseRuntime);
  expect((await (await f.open()).selectForBoot(readRuntime)).directory).toBeNull();
  expect(readRuntime).not.toHaveBeenCalled();
  expect(f.verifyRenderer).not.toHaveBeenCalled();
});

it("retires the previous UI after promotion while protecting booted, trial, offered and busy bundles", async () => {
  const { root } = await fixture();
  const ids = "1234567".split("").map((s) => s.repeat(64));
  const [old, busy, offer, previous, booted, trial, newer] = ids;
  for (const renderer of ids) {
    const dir = path.join(root, renderer);
    await mkdir(dir, { mode: 0o700 });
    await mkdir(path.join(dir, "Neko Agent.app"));
    await writeFile(path.join(dir, "approval.json"), "{}");
    if (renderer === previous || renderer === booted)
      await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const count = await retireRendererArtifacts(
    root,
    { baseRuntime, renderer: booted! },
    {
      protectedIds: async () => new Set([offer!, booted!, trial!]),
      inUse: async (file) => path.basename(file) === busy,
      verify: async (item) =>
        path.join(root, item.renderer, "Neko Agent.app/Contents/Resources/app-dist"),
    },
  );
  expect(count).toBe(2);
  expect((await readdir(root)).sort()).toEqual([busy, offer, booted, trial, newer]);
  expect(await readdir(root)).not.toContain(old);
});

it("protects both sides of a staged renderer change", async () => {
  const f = await fixture();
  const store = await f.open();
  await store.stage(first, baseRuntime);
  await (await store.selectForBoot(async () => baseRuntime)).markReady();
  await store.stage(second, baseRuntime);
  expect(await store.protectedRenderers()).toEqual(new Set([first.renderer, second.renderer]));
  expect((await store.selectForBoot(async () => baseRuntime)).previous).toEqual(first);
});
