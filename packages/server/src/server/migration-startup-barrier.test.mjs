import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertNoPendingHomeMigration,
  checkMigrationAfterPidLock,
  HOME_MIGRATION_PENDING_MARKER,
} from "./migration-startup-barrier.ts";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-barrier-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, marker: path.join(home, HOME_MIGRATION_PENDING_MARKER) };
}

test("absent marker permits startup without releasing owned lock", async (t) => {
  const { home } = fixture(t);
  let released = false;
  await checkMigrationAfterPidLock(home, async () => {
    released = true;
  });
  assert.equal(released, false);
});

for (const type of ["file", "directory", "dangling symlink"]) {
  test(`${type} pending marker blocks and survives startup refusal`, async (t) => {
    const { home, marker } = fixture(t);
    if (type === "file") fs.writeFileSync(marker, '{"state":"committed","pid":0}');
    else if (type === "directory") fs.mkdirSync(marker);
    else fs.symlinkSync(path.join(home, "missing"), marker);
    let releases = 0;
    await assert.rejects(
      checkMigrationAfterPidLock(home, async () => {
        releases++;
      }),
      /pending home migration/,
    );
    assert.equal(releases, 1);
    assert.ok(fs.lstatSync(marker));
    await assert.rejects(assertNoPendingHomeMigration(home), /pending home migration/);
  });
}

test("filesystem errors fail closed and release is attempted", async (t) => {
  const { home } = fixture(t);
  const notDirectory = path.join(home, "file");
  fs.writeFileSync(notDirectory, "x");
  let released = false;
  await assert.rejects(
    checkMigrationAfterPidLock(notDirectory, async () => {
      released = true;
    }),
    { code: "ENOTDIR" },
  );
  assert.equal(released, true);
});

test("entrypoint source contracts gate supervisor and direct worker", () => {
  const supervisor = fs.readFileSync(
    new URL("../../scripts/supervisor-entrypoint.ts", import.meta.url),
    "utf8",
  );
  assert.ok(
    supervisor.indexOf("await acquirePidLock(") <
      supervisor.indexOf("await checkMigrationAfterPidLock("),
  );
  assert.ok(
    supervisor.indexOf("await checkMigrationAfterPidLock(") <
      supervisor.indexOf("const supervisor = runSupervisor("),
  );
  assert.match(
    supervisor,
    /checkMigrationAfterPidLock\(paseoHome, \(\) =>\s*releasePidLock\(paseoHome, \{ ownerPid: process.pid \}\)/,
  );
  const worker = fs.readFileSync(new URL("./daemon-worker.ts", import.meta.url), "utf8");
  assert.ok(
    worker.indexOf("assertNoPendingHomeMigration(paseoHome)") <
      worker.indexOf("loadConfig(paseoHome)"),
  );
});

test("desktop/CLI launcher and direct factory gate before side effects", () => {
  const launcher = fs.readFileSync(new URL("./daemon-instance.ts", import.meta.url), "utf8");
  const start = launcher.slice(launcher.indexOf("export async function startDaemonInstance"));
  assert.ok(start.indexOf("await assertNoPendingHomeMigration(input.home)") >= 0);
  assert.ok(
    start.indexOf("await assertNoPendingHomeMigration(input.home)") <
      start.indexOf("const child = spawn("),
  );
  const bootstrap = fs.readFileSync(new URL("./bootstrap.ts", import.meta.url), "utf8");
  const factory = bootstrap.slice(bootstrap.indexOf("export async function createPaseoDaemon("));
  assert.ok(
    factory.indexOf("await assertNoPendingHomeMigration(config.paseoHome)") <
      factory.indexOf("return createPaseoDaemonInternal("),
  );
});

import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { authenticateInstalledMaintenanceGrant } from "./installed-maintenance-continuation.ts";

test("maintenance continuation requires a real asymmetric grant for every exact binding", () => {
  const pair = generateKeyPairSync("ed25519");
  const owner = {
    pid: process.pid,
    startedAt: "OS start identity",
    executable: "/private/candidate.app/Contents/MacOS/Paseo",
  };
  const marker = {
    schemaVersion: 1,
    purpose: "installed-maintenance",
    planDigest: "a".repeat(64),
    nonce: "b".repeat(64),
    home: "/private/home",
    serverId: "srv_fixture",
    sourceRevision: "c".repeat(40),
    teamId: "3S673N48Y4",
    candidateToken: "d".repeat(32),
    candidateAsarSha256: "e".repeat(64),
    owner,
    publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
  const payload = {
    ...marker,
    scope: "start-installed-daemon",
    executor: owner,
    generation: randomUUID(),
    challenge: {
      port: 12345,
      publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    },
  };
  const signature = sign(null, Buffer.from(JSON.stringify(payload)), pair.privateKey).toString(
    "base64",
  );
  const encode = (p = payload, s = signature) =>
    Buffer.from(JSON.stringify({ payload: p, signature: s })).toString("base64");
  assert.deepEqual(authenticateInstalledMaintenanceGrant(marker, encode()).marker, marker);
  for (const [key, value] of Object.entries({
    nonce: "0".repeat(64),
    home: "/foreign",
    serverId: "foreign",
    sourceRevision: "0".repeat(40),
    candidateAsarSha256: "0".repeat(64),
    candidateToken: "0".repeat(32),
    generation: randomUUID(),
    challenge: {
      port: 12346,
      publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    },
    executor: { ...owner, pid: process.pid + 1 },
  })) {
    assert.throws(() =>
      authenticateInstalledMaintenanceGrant(marker, encode({ ...payload, [key]: value })),
    );
  }
  assert.throws(() =>
    authenticateInstalledMaintenanceGrant(
      marker,
      Buffer.from(JSON.stringify({ token: marker.nonce })).toString("base64"),
    ),
  );
  assert.throws(() => authenticateInstalledMaintenanceGrant({ ...marker, extra: true }, encode()));
  assert.throws(() =>
    authenticateInstalledMaintenanceGrant(
      marker,
      encode(payload, Buffer.alloc(64).toString("base64")),
    ),
  );
});

test("a marker's self-issued grant cannot select a foreign Developer ID trust root", () => {
  const pair = generateKeyPairSync("ed25519");
  const owner = {
    pid: process.pid,
    startedAt: "OS identity",
    executable: "/private/foreign.app/Contents/MacOS/Paseo",
  };
  const marker = {
    schemaVersion: 1,
    purpose: "installed-maintenance",
    planDigest: "a".repeat(64),
    nonce: "b".repeat(64),
    home: "/private/home",
    serverId: "srv_fixture",
    sourceRevision: "c".repeat(40),
    teamId: "ZZZZZZZZZZ",
    candidateToken: "d".repeat(32),
    candidateAsarSha256: "e".repeat(64),
    owner,
    publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
  const payload = {
    ...marker,
    scope: "start-installed-daemon",
    executor: owner,
    generation: randomUUID(),
    challenge: {
      port: 12345,
      publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    },
  };
  const encoded = Buffer.from(
    JSON.stringify({
      payload,
      signature: sign(null, Buffer.from(JSON.stringify(payload)), pair.privateKey).toString(
        "base64",
      ),
    }),
  ).toString("base64");
  assert.throws(
    () => authenticateInstalledMaintenanceGrant(marker, encoded),
    /Untrusted.*signing root/,
  );
});

test("actual old386 signed-source barrier refuses durable activation on ordinary and dangling paths", async (t) => {
  const { home } = fixture(t);
  const old = execFileSync(
    "git",
    [
      "show",
      "386c318614cf9f8da91dc68fd85c6fa542c2f509:packages/server/src/server/migration-startup-barrier.ts",
    ],
    { encoding: "utf8" },
  );
  const modulePath = path.join(home, "old-barrier.ts");
  fs.writeFileSync(modulePath, old);
  const barrier = await import(pathToFileURL(modulePath).href);
  const marker = path.join(home, ".home-activation-lease-v1");
  fs.writeFileSync(marker, JSON.stringify({ purpose: "installed-maintenance", owner: "dead" }));
  await assert.rejects(barrier.assertNoPendingHomeMigration(home), /pending home migration/);
  fs.unlinkSync(marker);
  fs.symlinkSync(path.join(home, "missing"), marker);
  await assert.rejects(barrier.assertNoPendingHomeMigration(home), /pending home migration/);
  assert.equal(fs.lstatSync(marker).isSymbolicLink(), true);
});
