import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  InstalledVersionArchiveBusy,
  assertInstalledVersionArchiveLease,
  withInstalledVersionArchiveLease,
} from "./installed-version-archive-lease.mjs";

const read = { kind: "read", token: "a".repeat(32) };
const retire = {
  kind: "retire",
  currentToken: "b".repeat(32),
  installedRevision: "c".repeat(40),
  approvalDigest: "d".repeat(64),
};
const exec = promisify(execFile);
async function fixture(t) {
  const deploymentRoot = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "archive-exclusive-")),
  );
  t.after(() => fs.rm(deploymentRoot, { force: true, recursive: true }));
  const info = await fs.stat(deploymentRoot, { bigint: true });
  const deploymentIdentity = { dev: String(info.dev), ino: String(info.ino) };
  const common = { deploymentRoot, deploymentIdentity, assertCurrent: async () => true };
  return {
    common,
    deploymentRoot,
    lock: path.join(deploymentRoot, ".version-archive-exclusive-v1.lock"),
  };
}

test("serializes retirement against exact read and awaited Squirrel-like reader closure", async (t) => {
  const f = await fixture(t);
  const entered = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let prior;
  const operation = withInstalledVersionArchiveLease(
    { ...f.common, operation: read },
    async (lease) => {
      prior = lease;
      await assertInstalledVersionArchiveLease(lease, {
        deploymentRoot: f.deploymentRoot,
        operation: read,
      });
      await assert.rejects(
        assertInstalledVersionArchiveLease(lease, {
          deploymentRoot: f.deploymentRoot,
          operation: retire,
        }),
        /outside/,
      );
      lease.trackReader(closed.promise);
      entered.resolve();
    },
  );
  await entered.promise;
  await assert.rejects(
    withInstalledVersionArchiveLease({ ...f.common, operation: retire }, () => assert.fail()),
    InstalledVersionArchiveBusy,
  );
  closed.resolve();
  await operation;
  await assert.rejects(
    assertInstalledVersionArchiveLease(prior, {
      deploymentRoot: f.deploymentRoot,
      operation: read,
    }),
    /outside/,
  );
  assert.equal(
    await withInstalledVersionArchiveLease({ ...f.common, operation: retire }, () => "safe"),
    "safe",
  );
});

test("retirement binds exact approval; changed authority refuses operation", async (t) => {
  const f = await fixture(t);
  let current = true;
  await withInstalledVersionArchiveLease(
    { ...f.common, operation: retire, assertCurrent: async () => current },
    async (lease) => {
      current = false;
      await assert.rejects(
        assertInstalledVersionArchiveLease(lease, {
          deploymentRoot: f.deploymentRoot,
          operation: retire,
        }),
        /authority changed/,
      );
    },
  );
  await assert.rejects(fs.stat(f.lock), { code: "ENOENT" });
});

test("ambiguous native ownership and rejected reader closure preserve exact locks", async (t) => {
  const a = await fixture(t);
  await withInstalledVersionArchiveLease({ ...a.common, operation: read }, (lease) =>
    lease.retainForNativeHandoff(),
  );
  await assert.rejects(
    withInstalledVersionArchiveLease({ ...a.common, operation: retire }, () => assert.fail()),
    InstalledVersionArchiveBusy,
  );
  const b = await fixture(t);
  await withInstalledVersionArchiveLease({ ...b.common, operation: read }, (lease) =>
    lease.trackReader(Promise.reject(Error("unknown child closure"))),
  );
  await assert.rejects(
    withInstalledVersionArchiveLease({ ...b.common, operation: retire }, () => assert.fail()),
    InstalledVersionArchiveBusy,
  );
});

test("native process exit leaves its durable lease; PID/age is not a takeover grant", async (t) => {
  const f = await fixture(t);
  const module = new URL("./installed-version-archive-lease.mjs", import.meta.url).href;
  await exec(process.execPath, [
    "--input-type=module",
    "-e",
    `
    import {withInstalledVersionArchiveLease} from ${JSON.stringify(module)};
    await withInstalledVersionArchiveLease({
      ...${JSON.stringify(f.common)}, operation:${JSON.stringify(read)}, assertCurrent: async()=>true
    }, () => process.exit(0));`,
  ]);
  const saved = JSON.parse(await fs.readFile(f.lock, "utf8"));
  assert.equal(saved.operation.token, read.token);
  await assert.rejects(
    withInstalledVersionArchiveLease({ ...f.common, operation: retire }, () => assert.fail()),
    InstalledVersionArchiveBusy,
  );
});
