import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { exactProducerJob, withProducerScope } from "./local-release-producer-guard.mjs";

const req = {
  nextVersion: "0.16.42",
  buildVersion: "20261124.10.0",
  nextRevision: "a".repeat(40),
  sourceTree: "b".repeat(40),
  predecessorRevision: "c".repeat(40),
};
async function fixture(t) {
  const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "paseo-producer-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

test("two independent worktree processes cannot overlap one product producer even for different inputs", async (t) => {
  const home = await fixture(t);
  const left = path.join(home, "worktree-on-disk-a"),
    right = path.join(home, "worktree-on-disk-b");
  await fs.mkdir(left);
  await fs.mkdir(right);
  const script = `import { withProducerScope, exactProducerJob } from ${JSON.stringify(import.meta.resolve("./local-release-producer-guard.mjs"))};
    const job=exactProducerJob(${JSON.stringify(req)});
    await withProducerScope(${JSON.stringify(home)},async lease=>{
      await lease.setActive({phase:"pre-sign",job,worktree:process.cwd()});
      console.log("held");
      process.stdin.resume();
      await new Promise(()=>{});
    });`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: left,
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const closed = once(child, "exit");
  const first = await Promise.race([
    once(child.stdout, "data").then(([b]) => String(b).trim()),
    closed.then(() => "died"),
  ]);
  assert.equal(first, "held");
  for (const version of [req.nextVersion, "0.16.43"]) {
    const candidate = exactProducerJob({ ...req, nextVersion: version });
    const competitor = `import {withProducerScope} from ${JSON.stringify(import.meta.resolve("./local-release-producer-guard.mjs"))};
      await withProducerScope(${JSON.stringify(home)},async lease=>console.log(await lease.readJob(${JSON.stringify(candidate)})));`;
    const rival = spawn(process.execPath, ["--input-type=module", "-e", competitor], {
      cwd: right,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let error = "";
    rival.stderr.on("data", (b) => {
      error += String(b);
    });
    const [code] = await once(rival, "close");
    assert.notEqual(code, 0);
    assert.match(error, /already running/);
  }
  child.kill("SIGKILL");
  await closed;
  await withProducerScope(home, async (lease) => {
    const prior = await lease.readActive();
    assert.deepEqual(prior, { phase: "pre-sign", job: exactProducerJob(req), worktree: left });
    await lease.setActive(null);
  });
});

test("restart reuses one sealed exact slot regardless of requesting checkout and blocks identity collision", async (t) => {
  const home = await fixture(t);
  const job = exactProducerJob(req);
  const sealed = { source: "other-worktree", zipSha: "verified-fixture" };
  await withProducerScope(home, async (lease) => await lease.sealJob(job, sealed));
  await withProducerScope(home, async (lease) => {
    assert.deepEqual(await lease.readJob(job), { schema: 1, job, producer: sealed });
    await assert.rejects(
      lease.readJob(exactProducerJob({ ...req, nextRevision: "d".repeat(40) })),
      /different committed source/,
    );
    await assert.rejects(
      lease.readJob(exactProducerJob({ ...req, nextVersion: "0.16.43" })),
      /different committed source/,
    );
    assert.equal(
      await lease.readJob(exactProducerJob({ ...req, buildVersion: "20261124.11.0" })),
      null,
    );
    await assert.rejects(lease.sealJob(job, { source: "second-build" }), /result changed/);
  });
});
