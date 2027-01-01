import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { attemptInUse } from "./local-signing-attempts.mjs";
import { snapshotOwnedVerificationBundle } from "./owned-verification-extract.mjs";

const identity = (s) => ({ dev: s.dev.toString(), ino: s.ino.toString() });

async function privateDirectory(dir) {
  const s = await fs.lstat(dir, { bigint: true });
  if (
    !s.isDirectory() ||
    s.uid !== BigInt(process.getuid()) ||
    (s.mode & 0o777n) !== 0o700n ||
    (await fs.realpath(dir)) !== dir
  )
    throw Error("Untrusted verification extraction directory");
  return identity(s);
}

export async function pinFreshReleaseExtraction(attempt) {
  const scratch = path.join(attempt, "verified-extract");
  const attemptId = await privateDirectory(attempt);
  await fs.mkdir(scratch, { mode: 0o700 });
  const scratchId = await privateDirectory(scratch);
  if (attemptId.dev !== scratchId.dev) throw Error("Verification extraction crosses a device");
  return { attempt, attemptId, scratch, scratchId };
}

async function writeRecord(owned, name, payload) {
  const file = await fs.open(path.join(owned.attempt, name), "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(payload));
    await file.sync();
  } finally {
    await file.close();
  }
  const dir = await fs.open(owned.attempt, "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

async function stillOwned(owned, file, snapshot) {
  return (
    equal(await privateDirectory(owned.attempt), owned.attemptId) &&
    equal(await privateDirectory(owned.scratch), owned.scratchId) &&
    snapshot.bundleIdentity.dev === owned.scratchId.dev &&
    equal(await snapshotOwnedVerificationBundle(file), snapshot)
  );
}

async function isIdle(file, active, wait) {
  for (let tries = 0; tries < 3; tries++) {
    if (!(await active(file))) return true;
    if (tries < 2) await wait(250);
  }
  return false;
}

/** Only the fresh preparation call may use this capability. No older-attempt
 * scanning/adoption, no updater scope and no cleanup after unclear interruption. */
export async function reclaimFreshReleaseExtraction(
  owned,
  snapshot,
  outcome,
  { active = attemptInUse, wait = delay, verify },
) {
  const file = path.join(owned.scratch, "Neko Agent.app");
  const quarantine = path.join(owned.scratch, ".retired-verification.pending");
  try {
    await verify();
    if (!(await stillOwned(owned, file, snapshot))) return "retained-uncertain";
    if (!(await isIdle(file, active, wait))) return "retained-active";
    const intent = { schemaVersion: 1, outcome, snapshot, extraction: owned.scratchId };
    await writeRecord(owned, "verification-extract-cleanup-intent.json", intent);
    await fs.mkdir(quarantine, { mode: 0o700 });
    const quarantineId = await privateDirectory(quarantine);
    if (!(await stillOwned(owned, file, snapshot)) || (await active(file)))
      return "retained-uncertain";
    // Fixed newly created private destination; never replace someone else's artifact.
    const detached = path.join(quarantine, "Neko Agent.app");
    await fs.rename(file, detached);
    await verify();
    if (
      !equal(await privateDirectory(quarantine), quarantineId) ||
      !(await stillOwned(owned, detached, snapshot)) ||
      (await active(detached))
    )
      return "retained-uncertain";
    await fs.rm(detached, { recursive: true });
    await fs.rmdir(quarantine);
    await writeRecord(owned, "verification-extract-cleanup-result.json", {
      ...intent,
      state: "reclaimed",
    });
    return "reclaimed";
  } catch {
    // A foreign/changed/locked name or failed process probe confers no authority.
    // An interrupted quarantine remains for separate exact review, never auto-adopted.
    return "retained-uncertain";
  }
}
