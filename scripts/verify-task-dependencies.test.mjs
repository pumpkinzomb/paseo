import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { dependencyInputs } from "./dev-update-dependencies.mjs";
import { verifyTaskDependencies } from "./verify-task-dependencies.mjs";

const id = "11111111-2222-3333-4444-555555555555";
async function fixture(t, withPaseoTypecheck = false) {
  const main = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "verify-task-route-")));
  t.after(() => fs.rm(main, { recursive: true, force: true }));
  const root = path.join(main, "task");
  const workspace = path.join(root, "packages/desktop");
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "paseo" }));
  await fs.writeFile(path.join(root, "package-lock.json"), "{}");
  await fs.writeFile(path.join(workspace, "package.json"), "{}");
  const git = (args) => execFileSync("git", args, { cwd: root });
  git(["init", "-q"]);
  git(["add", "package.json", "package-lock.json", "packages/desktop/package.json"]);
  const taskBin = path.join(root, "node_modules/vendor/compiler.js");
  await fs.mkdir(path.dirname(taskBin), { recursive: true });
  await fs.writeFile(taskBin, "#!/usr/bin/env node\n", { mode: 0o700 });
  await fs.mkdir(path.join(root, "node_modules/.bin"));
  const name = withPaseoTypecheck ? "tsgo" : "compiler";
  await fs.symlink("../vendor/compiler.js", path.join(root, "node_modules/.bin", name));
  await fs.mkdir(path.join(main, "node_modules/.bin"), { recursive: true });
  const stale = path.join(main, "node_modules/.bin/stale-only");
  await fs.writeFile(stale, "stale ancestor", { mode: 0o700 });
  const entries = {
    "node_modules/vendor/compiler.js": { executable: true },
    [`node_modules/.bin/${name}`]: { link: "../vendor/compiler.js" },
  };
  const declarations = [];
  if (withPaseoTypecheck) {
    await fs.mkdir(path.join(root, "node_modules/@getpaseo"));
    for (const [workspaceName, declaration] of [
      ["protocol", "dist/messages.d.ts"],
      ["client", "dist/index.d.ts"],
      ["server", "dist/server/server/daemon-instance.d.ts"],
    ]) {
      const target = path.join(root, "packages", workspaceName, declaration);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, "export {};\n");
      const relative = `node_modules/@getpaseo/${workspaceName}`;
      const link = `../../packages/${workspaceName}`;
      await fs.symlink(link, path.join(root, relative));
      entries[relative] = { link };
      declarations.push(target);
    }
  }
  const receipt = path.join(root, ".managed-dependencies.json");
  const proof = {
    schemaVersion: 1,
    root,
    generation: 1,
    preparationId: id,
    inputs: await dependencyInputs(root),
    entries,
  };
  await fs.writeFile(receipt, JSON.stringify(proof), { mode: 0o600 });
  return { main, root, workspace, taskBin, receipt, declarations, proof };
}

test("valid private task routes prove an exact local named tool; no parent fallback", async (t) => {
  const f = await fixture(t);
  assert.equal(
    (await verifyTaskDependencies(f.root, { from: "packages/desktop", bins: ["compiler"] }))
      .binaries.compiler,
    f.taskBin,
  );
  await assert.rejects(
    verifyTaskDependencies(f.root, { bins: ["stale-only"] }),
    /ancestor PATH fallback/,
  );
  await assert.rejects(verifyTaskDependencies(f.workspace), /exact physical task checkout root/);
});
test("a sealed regular node_modules leaf is not mistaken for a package directory", async (t) => {
  const f = await fixture(t);
  const payload = path.join(f.root, "node_modules/payload");
  await fs.writeFile(payload, "recorded fixture");
  f.proof.entries["node_modules/payload"] = { executable: false };
  await fs.writeFile(f.receipt, JSON.stringify(f.proof));
  await assert.doesNotReject(verifyTaskDependencies(f.root));
  await fs.unlink(payload);
  await fs.symlink(path.join(f.main, "task/node_modules/vendor/compiler.js"), payload);
  await assert.rejects(verifyTaskDependencies(f.root), /Dependency route changed/);
});

test("a different project's same-named script never requires the Paseo bootstrap tools", async (t) => {
  const f = await fixture(t);
  const config = path.join(f.root, "paseo.json");
  await fs.writeFile(
    config,
    JSON.stringify({ scripts: { typecheck: { command: "node own-check" } } }),
  );
  await assert.doesNotReject(verifyTaskDependencies(f.root, { paseoTypecheck: "if-paseo" }));
  await fs.writeFile(
    config,
    JSON.stringify({ scripts: { typecheck: { command: "node ./scripts/task-typecheck.mjs" } } }),
  );
  await assert.rejects(
    verifyTaskDependencies(f.root, { paseoTypecheck: "if-paseo" }),
    /ancestor PATH fallback/,
  );
});

test("missing, foreign, active, and stale-input receipts fail closed without repair writes", async (t) => {
  const f = await fixture(t);
  const lock = path.join(f.root, ".managed-dependency-setup.lock");
  await fs.writeFile(lock, "");
  await assert.rejects(verifyTaskDependencies(f.root), /awaiting writer closure/);
  await fs.unlink(lock);
  await fs.writeFile(f.receipt, JSON.stringify({ ...f.proof, root: f.main }));
  await assert.rejects(verifyTaskDependencies(f.root), /foreign managed task/);
  await fs.writeFile(f.receipt, JSON.stringify(f.proof));
  await fs.writeFile(path.join(f.root, "package-lock.json"), '{"changed":true}');
  await assert.rejects(verifyTaskDependencies(f.root), /frozen dependency inputs changed/);
  await fs.unlink(f.receipt);
  await assert.rejects(verifyTaskDependencies(f.root), { code: "ENOENT" });
});
test("rejects unrecorded workspace shadows, linked packages and tools outside task", async (t) => {
  const f = await fixture(t);
  const shadow = path.join(f.workspace, "node_modules");
  await fs.mkdir(shadow);
  await assert.rejects(verifyTaskDependencies(f.root), /unrecorded node_modules/);
  await fs.rmdir(shadow);
  await fs.mkdir(path.join(f.root, "node_modules/.vite"));
  await assert.doesNotReject(verifyTaskDependencies(f.root));
  const parked = path.join(f.main, "former-vendor");
  const vendor = path.dirname(f.taskBin);
  await fs.rename(vendor, parked);
  await fs.symlink(parked, vendor);
  await assert.rejects(verifyTaskDependencies(f.root), /dependency route/i);
});
test("Paseo typecheck binds private compiler and own protocol/client/server declarations", async (t) => {
  const f = await fixture(t, true);
  assert.equal(
    (await verifyTaskDependencies(f.root, { paseoTypecheck: true })).binaries.tsgo,
    f.taskBin,
  );
  const missing = f.declarations[0];
  await fs.unlink(missing);
  await assert.rejects(
    verifyTaskDependencies(f.root, { paseoTypecheck: true }),
    /Paseo declarations are missing/,
  );
  // Source-repair preflight is still usable before task-local build generates declarations.
  await assert.doesNotReject(verifyTaskDependencies(f.root));
  await fs.writeFile(missing, "export {};\n");
  await fs.unlink(path.join(f.root, "node_modules/.bin/tsgo"));
  const receipt = { ...f.proof, entries: { ...f.proof.entries } };
  delete receipt.entries["node_modules/.bin/tsgo"];
  await fs.rmdir(path.join(f.root, "node_modules/.bin"));
  await fs.writeFile(f.receipt, JSON.stringify(receipt));
  await fs.writeFile(path.join(f.main, "node_modules/.bin/tsgo"), "old ancestor", { mode: 0o700 });
  await assert.rejects(
    verifyTaskDependencies(f.root, { paseoTypecheck: true }),
    /ancestor PATH fallback/,
  );
});
