import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { viteOutput } from "./task-vite-output.js";

import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { cargoCache } from "./task-build-output.js";

it("accepts only a tagged Cargo tree with tracked provenance and confined artifacts", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cargo-retire-")));
  try {
    const target = join(root, "nested/target"),
      deps = join(target, "debug/deps");
    const check = () =>
      cargoCache(root, "nested/target/", async (name) =>
        name === "nested/Cargo.toml" ? "[workspace]" : "",
      );
    await mkdir(deps, { recursive: true });
    const file = join(deps, "libdemo-123456789abcdeff.rlib");
    await writeFile(file, "build");
    await writeFile(join(target, "debug/.cargo-lock"), "");
    expect(await check()).toBe(false);
    await writeFile(join(target, "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
    expect(await check()).toBe(true);
    expect(await cargoCache(root, "nested/target/", async () => "")).toBe(false);
    await link(file, join(deps, "libdemo-1111111111111111.rlib"));
    expect(await check()).toBe(true);
    for (const name of ["world.db", "notes.txt", "debug/secret.rs", "debug/deps/demo.rlib"]) {
      const path = join(target, name);
      await writeFile(path, "keep");
      expect(await check()).toBe(false);
      await rm(path);
    }
    await symlink(root, join(target, "other"));
    expect(await check()).toBe(false);
    await rm(join(target, "other"));
    await link(file, join(root, "external"));
    expect(await check()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("checks hashed Vite entries, public copies, emitted manifests and compressed siblings", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vite-retire-")));
  try {
    const dist = join(root, "web/dist"),
      entry = "assets/index-12345678.js";
    const manifest = JSON.stringify({
      scripts: { build: "vite build" },
      devDependencies: { vite: "1" },
    });
    const tracked = async (file: string) =>
      file === "web/package.json"
        ? manifest
        : 'this.emitFile({ type: "asset", fileName: "features.json" })';
    const sha = createHash("sha1").update("blob 4\0font").digest("hex");
    const check = () =>
      viteOutput(
        root,
        "web/dist/",
        tracked,
        async (prefix) => "100644 blob " + sha + "\t" + prefix + "font.woff2\0",
      );
    await mkdir(join(dist, "assets"), { recursive: true });
    await writeFile(
      join(dist, "index.html"),
      '<script type="module" src="/play/' + entry + '"></script>',
    );
    expect(await check()).toBe(false);
    await writeFile(join(dist, entry), "bundle");
    await writeFile(join(dist, entry + ".gz"), gzipSync("bundle"));
    await writeFile(join(dist, "font.woff2"), "font");
    await writeFile(
      join(dist, "features.json"),
      JSON.stringify({ overlay: { entry, files: [entry] } }),
    );
    expect(await check()).toBe(true);
    const cache = join(root, "web/.cache/review");
    await mkdir(cache, { recursive: true });
    await (await import("node:fs/promises")).cp(dist, cache, { recursive: true });
    const review = () =>
      viteOutput(
        root,
        "web/.cache/",
        tracked,
        async (prefix) => "100644 blob " + sha + "\t" + prefix + "font.woff2\0",
      );
    expect(await review()).toBe(true);
    await writeFile(join(cache, "manual.txt"), "keep");
    expect(await review()).toBe(false);
    await writeFile(join(dist, "notes.txt"), "keep");
    expect(await check()).toBe(false);
    await rm(join(dist, "notes.txt"));
    await writeFile(join(dist, "font.woff2"), "changed");
    expect(await check()).toBe(false);
    await writeFile(join(dist, "font.woff2"), "font");
    await writeFile(join(dist, entry + ".gz"), gzipSync("other"));
    expect(await check()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("requires a matching Cargo unit, output marker and dependency reference for generated Rust", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cargo-unit-")));
  try {
    const base = join(root, "target");
    const unit = "debug/build/demo/0123456789abcdef";
    for (const dir of ["out", "run", "fingerprint"])
      await mkdir(join(base, unit, dir), { recursive: true });
    const check = () => cargoCache(root, "target/", async () => "[package]");
    await writeFile(join(base, "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55");
    await writeFile(join(base, "debug/.cargo-lock"), "");
    await writeFile(join(base, unit, "fingerprint/invoked.timestamp"), "");
    await writeFile(join(base, unit, "out/demo.d"), "");
    await writeFile(join(base, unit, "out/demo"), "compiled");
    await writeFile(join(base, unit, "out/generated.rs"), "generated");
    expect(await check()).toBe(false);
    await writeFile(join(base, unit, "run/root-output"), join(base, unit, "out"));
    expect(await check()).toBe(false);
    await writeFile(join(base, unit, "out/demo.d"), "demo: target/" + unit + "/out/generated.rs");
    expect(await check()).toBe(true);
    await writeFile(join(base, unit, "out/notes.rs"), "keep");
    expect(await check()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("only recognizes explicitly selected ignored trees and rejects local state and links", async () => {
  const { declaredTaskOutput } = await import("./workspace-task-finalization.js");
  const root = await realpath(await mkdtemp(join(tmpdir(), "output-policy-")));
  try {
    const dir = join(root, "game/export");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "game.xyz"), "generated");
    const check = () => declaredTaskOutput(root, "game/export/", "other\0game/export\0");
    expect(await check()).toBe(true);
    expect(await declaredTaskOutput(root, "game/export/", "game/*")).toBe(false);
    await writeFile(join(dir, ".env.local"), "keep");
    expect(await check()).toBe(false);
    await rm(join(dir, ".env.local"));
    await symlink(root, join(dir, "outside"));
    expect(await check()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
