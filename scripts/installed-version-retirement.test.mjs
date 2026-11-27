import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  promoteInstalledVersionArchive,
  versionPromotionIdentity,
} from "./installed-version-promotion.mjs";
import {
  InstalledVersionArchiveBusy,
  withInstalledVersionArchiveLease,
} from "./installed-version-archive-lease.mjs";
import { retireForwardOnlyVersionArchives } from "./installed-version-retirement.mjs";

async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "version-retirement-")));
  t.after(() => fs.rm(base, { recursive: true }));
  const deploymentRoot = path.join(base, "deployment");
  await fs.mkdir(deploymentRoot, { mode: 0o700 });
  const deploymentIdentity = versionPromotionIdentity(
    await fs.stat(deploymentRoot, { bigint: true }),
  );
  const args = { deploymentRoot, deploymentIdentity };
  async function make(n, version = `0.16.${n}`) {
    const bytes = Buffer.from(`artifact ${n}`);
    const artifact = {
      version,
      build: `20261121.${n}.0`,
      token: n.toString(16).repeat(32),
      revision: (n + 1).toString(16).repeat(40),
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sha512: createHash("sha512").update(bytes).digest("hex"),
      bytes: bytes.length,
    };
    const sourceFile = path.join(base, `source-${n}.zip`);
    await fs.writeFile(sourceFile, bytes, { mode: 0o600 });
    const proof = await promoteInstalledVersionArchive({
      ...args,
      artifact,
      sourceFile,
      sourceIdentity: versionPromotionIdentity(await fs.stat(sourceFile, { bigint: true })),
    });
    return { artifact, zip: path.join(deploymentRoot, proof.archiveRelativePath), bytes };
  }
  const older = await make(1);
  const previous = await make(2, "0.16.3");
  const current = await make(3);
  const state = {
    deploymentIdentity,
    approvalDigest: "e".repeat(64),
    signedInstalled: current.artifact,
    finalizedLineage: [current.artifact, previous.artifact, older.artifact],
    ownedArchives: [older.artifact, previous.artifact, current.artifact],
    completedScratchTokens: [older.artifact.token, previous.artifact.token],
    controls: {
      idle: true,
      provisioning: false,
      finalizing: false,
      recovering: false,
      nativeUpdate: false,
      pendingTokens: [],
      rollbackTokens: [],
      offerToken: current.artifact.token,
    },
  };
  let inLease = false;
  const ports = {
    withIdleInstallerLease: async (run) => {
      assert.equal(inLease, false);
      inLease = true;
      try {
        return await run();
      } finally {
        inLease = false;
      }
    },
    readVerifiedState: async () => {
      assert.equal(inLease, true);
      return state;
    },
    archiveInUse: async () => {
      assert.equal(inLease, true);
      return false;
    },
  };
  return { args, ports, older, previous, current, state, deploymentRoot };
}

test("a verified batch reclaims only historical ZIPs and keeps compact facts and current archive", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await retireForwardOnlyVersionArchives(f.args, f.ports), [
    { token: f.older.artifact.token, outcome: "retired" },
    { token: f.previous.artifact.token, outcome: "retired" },
  ]);
  for (const item of [f.older, f.previous]) {
    await assert.rejects(fs.stat(path.dirname(item.zip)), { code: "ENOENT" });
    const tombstone = path.join(
      f.deploymentRoot,
      ".retirement-v1",
      item.artifact.token + ".retired-v1.json",
    );
    const compact = JSON.parse(await fs.readFile(tombstone, "utf8"));
    assert.deepEqual(compact.owner.artifact, item.artifact);
  }
  assert.equal(
    path.dirname(path.dirname(f.previous.zip)),
    path.dirname(path.dirname(f.current.zip)),
  );
  assert.deepEqual(await fs.readFile(f.current.zip), f.current.bytes);
  assert.deepEqual(
    (await retireForwardOnlyVersionArchives(f.args, f.ports)).map(({ outcome }) => outcome),
    ["already-retired", "already-retired"],
  );
});

test("no verified Apply, pending demands, rollback claims or scratch dependence can authorize removal", async (t) => {
  const f = await fixture(t);
  const controls = f.state.controls;
  for (const next of [
    { ...controls, pendingTokens: [f.older.artifact.token] },
    { ...controls, rollbackTokens: [f.previous.artifact.token] },
    { ...controls, recovering: true },
  ]) {
    f.state.controls = next;
    assert.deepEqual(await retireForwardOnlyVersionArchives(f.args, f.ports), []);
  }
  f.state.controls = controls;
  f.state.finalizedLineage = [f.previous.artifact, f.older.artifact];
  assert.deepEqual(await retireForwardOnlyVersionArchives(f.args, f.ports), []);
  assert.deepEqual(await fs.readFile(f.previous.zip), f.previous.bytes);
});

test("mixed slot and active owner are retained while independent eligibility can proceed", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(path.dirname(f.older.zip), "keep.txt"), "user-owned");
  const result = await retireForwardOnlyVersionArchives(f.args, f.ports);
  assert.deepEqual(
    result.map((item) => item.outcome),
    ["retained", "retired"],
  );
  assert.deepEqual(await fs.readFile(f.older.zip), f.older.bytes);
  await fs.unlink(path.join(path.dirname(f.older.zip), "keep.txt"));
  f.ports.archiveInUse = async () => true;
  assert.equal((await retireForwardOnlyVersionArchives(f.args, f.ports))[0].outcome, "retained");
  assert.deepEqual(await fs.readFile(f.older.zip), f.older.bytes);
});

test("interrupted unlink leaves exact quarantined payload and persistent claim; replay never steals", async (t) => {
  const f = await fixture(t);
  f.state.completedScratchTokens = [f.older.artifact.token];
  f.ports.beforeUnlink = async () => {
    throw Error("simulated exit before unlink");
  };
  assert.equal((await retireForwardOnlyVersionArchives(f.args, f.ports))[0].outcome, "uncertain");
  const claim = path.join(f.deploymentRoot, ".retirement-v1", f.older.artifact.token + ".lock");
  const record = JSON.parse(await fs.readFile(claim, "utf8"));
  assert.deepEqual(
    await fs.readFile(path.join(record.quarantine, "owned-slot", "candidate.zip")),
    f.older.bytes,
  );
  await assert.rejects(fs.stat(path.dirname(f.older.zip)), { code: "ENOENT" });
  assert.deepEqual(
    JSON.parse(
      await fs.readFile(path.join(record.quarantine, "owned-slot", "owner-v1.json"), "utf8"),
    ),
    record.owner,
  );
  assert.equal((await retireForwardOnlyVersionArchives(f.args, f.ports))[0].outcome, "retained");
  assert.deepEqual(await fs.readFile(f.previous.zip), f.previous.bytes);
});

test("an enrolled archive reader prevents the actual retirement executor entering its slots", async (t) => {
  const f = await fixture(t);
  await withInstalledVersionArchiveLease(
    {
      ...f.args,
      operation: { kind: "read", token: f.older.artifact.token },
      assertCurrent: async () => true,
    },
    async () => {
      await assert.rejects(
        retireForwardOnlyVersionArchives(f.args, f.ports),
        InstalledVersionArchiveBusy,
      );
      assert.deepEqual(await fs.readFile(f.older.zip), f.older.bytes);
    },
  );
});

test("an approval replacement while quarantined preserves the old payload", async (t) => {
  const f = await fixture(t);
  f.state.completedScratchTokens = [f.older.artifact.token];
  f.ports.beforeUnlink = async () => {
    f.state.approvalDigest = "f".repeat(64);
  };
  assert.equal((await retireForwardOnlyVersionArchives(f.args, f.ports))[0].outcome, "uncertain");
  const claim = path.join(f.deploymentRoot, ".retirement-v1", f.older.artifact.token + ".lock");
  const record = JSON.parse(await fs.readFile(claim, "utf8"));
  assert.deepEqual(
    await fs.readFile(path.join(record.quarantine, "owned-slot", "candidate.zip")),
    f.older.bytes,
  );
});
