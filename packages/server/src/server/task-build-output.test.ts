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
      '<script type="module" src="/' + entry + '"></script>',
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
