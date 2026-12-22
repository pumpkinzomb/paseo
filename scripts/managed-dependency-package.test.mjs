import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { copyManagedDependencies } from "../packages/server/scripts/build-managed-dependencies.mjs";

test("clean managed runtime loads the automatic donor and resolves the pinned pnpm", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "neko-managed-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const output = pathToFileURL(dir + path.sep);
  await copyManagedDependencies(output);
  const donor = await import(new URL("automatic-project-dependency-donor.mjs", output).href);
  assert.equal(typeof donor.automaticProjectDependencyDonor, "function");
  const { selectPinnedPnpm } = await import(new URL("task-pnpm.mjs", output).href);
  assert.equal(selectPinnedPnpm("10.34.9", () => "10.34.9").command, "pnpm");
});

test("new nested imports are copied and a stale output cannot conceal missing source", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "neko-managed-graph-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = pathToFileURL(dir + "/source/");
  const output = pathToFileURL(dir + "/output/");
  await copyManagedDependencies(source);
  const leaf = new URL("future-helper.mjs", source);
  await fs.appendFile(new URL("pinned-pnpm-path.mjs", source), '\nimport "./future-helper.mjs";\n');
  await fs.writeFile(leaf, "export const present=true;");
  await copyManagedDependencies(output, source);
  assert.equal(
    await fs.readFile(new URL("future-helper.mjs", output), "utf8"),
    "export const present=true;",
  );
  await fs.unlink(leaf);
  await assert.rejects(copyManagedDependencies(output, source), { code: "ENOENT" });
});
