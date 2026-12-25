import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { regressionReceipt } from "./regression-receipt.mjs";

test("only matching successful staged regressions can serve a clean local release", (t) => {
  const base = mkdtempSync(join(tmpdir(), "neko-receipt-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
  );
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, stdio: "pipe" });
  let time = 50;
  const root = join(base, "source"),
    lab = join(base, "lab"),
    cache = join(base, "receipts");
  const set = (r, f, data) => writeFileSync(join(r, f), data);
  for (const dir of [root, lab]) {
    mkdirSync(join(dir, "packages/server"), { recursive: true });
    mkdirSync(join(dir, "node_modules/vitest"), { recursive: true });
    mkdirSync(join(dir, "node_modules/.pnpm"), { recursive: true });
    set(dir, "node_modules/vitest/package.json", '{"version":"1.0.0"}');
    set(dir, "node_modules/.pnpm/lock.yaml", "a");
  }
  git(root, "init", "-q");
  set(root, ".gitignore", "node_modules\n.env.local\n");
  set(root, "packages/server/package.json", '{"devDependencies":{"vitest":"1.0.0"}}');
  git(root, "add", ".");
  const run = (mode = "release", dir = lab, extra = {}) =>
    regressionReceipt({ root: dir, cache, env: { ...env, ...extra }, mode, now: () => time });
  const save = () => run("record", root).finish(true);
  save();
  git(
    root,
    "-c",
    "user.name=Tests",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
  git(lab, "init", "-q");
  git(lab, "fetch", "--quiet", root, "HEAD");
  git(lab, "checkout", "-q", "--detach", "FETCH_HEAD");
  assert.equal(run().reuse, true);
  assert.equal(run("manual").reuse, false);
  assert.equal(run("release", lab, { TZ: "Test/Other" }).reuse, false);
  time += 6 * 3600000;
  assert.equal(run().reuse, false);
  save();
  assert.equal(run().reuse, true);
  set(lab, ".env.local", "different");
  assert.equal(run().reuse, false);
  rmSync(join(lab, ".env.local"));
  set(lab, "node_modules/.pnpm/lock.yaml", "other");
  assert.equal(run().reuse, false);
  set(lab, "node_modules/.pnpm/lock.yaml", "a");
  set(lab, "node_modules/vitest/package.json", '{"version":"0.0.1"}');
  assert.equal(run().reuse, false);
  set(lab, "node_modules/vitest/package.json", '{"version":"1.0.0"}');
  set(lab, "extra", "new");
  assert.equal(run().reuse, false);
  rmSync(join(lab, "extra"));
  assert.equal(run().reuse, true);
  run("record", root).finish(false);
  assert.equal(run().reuse, false);
  const pending = run("record", root);
  set(root, ".gitignore", "node_modules\n");
  pending.finish(true);
  assert.equal(run().reuse, false);
  save();
  assert.equal(run().reuse, false);
  git(root, "add", ".gitignore");
  save();
  assert.equal(run().reuse, false);
  assert.equal(readFileSync(join(cache, "last.json"), "utf8").includes(base), false);
  set(cache, "last.json", "{bad");
  assert.equal(run().reuse, false);
});
