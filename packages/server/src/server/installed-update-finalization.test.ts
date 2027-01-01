import { expect, test } from "vitest";
import { spawn } from "node:child_process";
import { observeInstalledUpdateControl } from "./installed-update-control.js";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import {
  chmod,
  symlink,
  lstat,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rm,
  realpath,
  rename,
} from "node:fs/promises";
import { createTempDir, removeTempDir } from "../test-utils/temp-dir.js";
import path from "node:path";
import {
  assertInstalledMaintenanceDestination,
  finalizeCompletedInstalledUpdate,
  inspectReleasedOfflineCompletion,
  resolveStartupReleasedOfflineCompletion,
  readFinalizedInstalledHandoff,
  readReleasedDirectMaintenanceArchiveAuthority,
  readClosedDirectApprovalForSupersession,
  withInstalledVersionRetirementFence,
  readFinalizedInstalledServiceRestart,
  readActiveInstalledServiceRestartForReadiness,
  recordInstalledRetentionEligibility,
  listInstalledRetentionCandidates,
  inspectFinalizedHistoricalLegacyZips,
  isReassignedReleasedMaintenancePid,
  recoverInterruptedArchiveRetirement,
} from "./installed-update-finalization.js";

async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup();
  try {
    await run(f);
  } finally {
    await removeTempDir(f.home);
  }
}
async function setup() {
  const home = await realpath(await createTempDir("finalize-installed-"));
  const root = path.join(home, ".paseo-installed"),
    active = path.join(root, "daemon-update-v1");
  await mkdir(root, { mode: 0o700 });
  await mkdir(active, { mode: 0o700 });
  const old = {
    uid: process.getuid!(),
    home,
    serverId: "server",
    pid: 10,
    startedAt: "old",
    listen: "127.0.0.1:12345",
    version: "1.0.0",
  };
  const current = { ...old, pid: 11, startedAt: "new", version: "2.0.0" };
  const hold = {
    schemaVersion: 1,
    token: "a".repeat(32),
    oldRevision: "b".repeat(40),
    nextRevision: "c".repeat(40),
    nextVersion: "2.0.0",
    original: old,
  };
  const receipt = {
    schemaVersion: 1,
    token: hold.token,
    revision: hold.nextRevision,
    instance: current,
  };
  const registration = ({ uid: _uid, ...fields }: typeof old) => ({
    schemaVersion: 1,
    approved: true,
    ...fields,
  });
  const write = (name: string, value: unknown, dir = active) =>
    writeFile(path.join(dir, name), JSON.stringify(value), { mode: 0o600 });
  await write("approval.json", {
    schemaVersion: 1,
    candidateDigest: "d".repeat(64),
    capability: hold,
  });
  await write("hold.json", hold);
  await write("receipt.json", receipt);
  await write("stopped.json", { schemaVersion: 1, token: hold.token, original: old });
  await write("native-commit.json", {
    schemaVersion: 1,
    token: hold.token,
    revision: hold.nextRevision,
  });
  await write("registration-preimage.json", registration(old));
  await write("daemon.json", registration(current), root);
  const input = {
    userHome: home,
    runningRevision: hold.nextRevision,
    runningVersion: "2.0.0",
    verifyCurrent: async () => {},
    readLive: async () => current,
  };
  return { home, root, active, old, current, hold, receipt, write, input };
}
test("retention requires exact completed lineage, live authority, and both installed ZIPs", async () => {
  await fixture(async (f) => {
    let original = f.current;
    let oldRevision = f.hold.nextRevision;
    await finalizeCompletedInstalledUpdate(f.input);

    const candidateRoot = path.join(f.root, "candidates");
    await mkdir(candidateRoot, { mode: 0o700 });
    async function advance(n: number, version = `${n + 2}.0.0`) {
      const token = String(n).repeat(32);
      const nextRevision = String(n + 1).repeat(40);
      const next = {
        ...original,
        pid: original.pid + 1,
        startedAt: version,
        version,
      };
      const hold = {
        ...f.hold,
        token,
        oldRevision,
        nextRevision,
        nextVersion: version,
        original,
      };
      const candidateDir = path.join(candidateRoot, token);
      await mkdir(candidateDir, { mode: 0o700 });
      const zip = path.join(candidateDir, "candidate.zip");
      const payload = `test ZIP ${version} for ${token}`;
      await writeFile(zip, payload, { mode: 0o600 });
      const pendingApproval = {
        schemaVersion: 1,
        candidateDigest: createHash("sha256").update(payload).digest("hex"),
        capability: hold,
      };
      const registration = ({ uid: _uid, ...fields }: typeof next) => ({
        schemaVersion: 1,
        approved: true,
        ...fields,
      });
      await f.write("approval.json", pendingApproval);
      await f.write("hold.json", hold);
      await f.write("stopped.json", { schemaVersion: 1, token, original });
      await f.write("receipt.json", {
        schemaVersion: 1,
        token,
        revision: nextRevision,
        instance: next,
      });
      await f.write("native-commit.json", {
        schemaVersion: 1,
        token,
        revision: nextRevision,
      });
      await f.write("registration-preimage.json", registration(original));
      await f.write("daemon.json", registration(next), f.root);
      original = next;
      oldRevision = nextRevision;
      const input = {
        ...f.input,
        runningRevision: nextRevision,
        runningVersion: version,
        requireCompletion: true,
        pendingApproval,
        readLive: async () => next,
      };
      return {
        input,
        zip,
        payload,
        id: {
          token,
          candidateDigest: pendingApproval.candidateDigest,
          nextRevision,
          nextVersion: version,
        },
      };
    }
    const rollback = await advance(1);
    expect(await finalizeCompletedInstalledUpdate(rollback.input)).toBe(true);
    await expect(recordInstalledRetentionEligibility(rollback.input)).rejects.toMatchObject({
      code: "ENOENT",
    });
    const current = await advance(2);
    const catalog = path.join(f.root, "retention-eligibility-v1");
    const receipt = path.join(catalog, `${current.id.token}.json`);
    const pendingReplacement = await current.input.readLive();
    await expect(
      readActiveInstalledServiceRestartForReadiness(f.home, pendingReplacement),
    ).resolves.toEqual(current.input.pendingApproval);
    await expect(
      readActiveInstalledServiceRestartForReadiness(f.home, {
        ...pendingReplacement,
        serverId: "other-host",
      }),
    ).rejects.toThrow("does not own");
    await expect(
      readFinalizedInstalledServiceRestart(f.home, await current.input.readLive()),
    ).rejects.toThrow();

    await expect(recordInstalledRetentionEligibility(current.input)).rejects.toThrow();
    expect(
      await recordInstalledRetentionEligibility({
        ...current.input,
        connectionOnly: true,
      }),
    ).toBeNull();
    expect(await finalizeCompletedInstalledUpdate(current.input)).toBe(true);
    const running = await current.input.readLive();
    await expect(readFinalizedInstalledServiceRestart(f.home, running)).resolves.toEqual(
      current.input.pendingApproval,
    );
    await expect(
      readFinalizedInstalledServiceRestart(f.home, { ...running, pid: running.pid + 1 }),
    ).rejects.toThrow("does not own");

    await expect(
      recordInstalledRetentionEligibility({
        ...current.input,
        readLive: async () => ({ ...original, pid: 99 }),
      }),
    ).rejects.toThrow("Retained proof no longer owns live registration");
    await expect(
      recordInstalledRetentionEligibility({
        ...current.input,
        runningVersion: "different",
      }),
    ).rejects.toThrow("Completed update does not describe running app");
    await writeFile(rollback.zip, "wrong candidate");
    await expect(recordInstalledRetentionEligibility(current.input)).rejects.toThrow(
      "Approved archive changed",
    );
    await expect(readFile(receipt)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(rollback.zip, rollback.payload);
    expect(await recordInstalledRetentionEligibility(current.input)).toMatchObject({
      current: current.id,
      retired: rollback.id,
    });
    expect(await recordInstalledRetentionEligibility(current.input)).toMatchObject({
      current: current.id,
      retired: rollback.id,
    });
    expect(await readdir(catalog)).toEqual([`${current.id.token}.json`]);
    expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual({
      schemaVersion: 1,
      current: current.id,
      retired: rollback.id,
    });
    expect(await readFile(current.zip, "utf8")).toBe(current.payload);
    expect(await readFile(rollback.zip, "utf8")).toBe(rollback.payload);

    // Same archive must serve current finalized restart and then historical
    // retention without retaining its legacy ZIP.
    const build = "20261121.3.0";
    const artifact = {
      token: current.id.token,
      version: current.id.nextVersion,
      revision: current.id.nextRevision,
      sha256: current.id.candidateDigest,
      sha512: createHash("sha512").update(current.payload).digest("hex"),
      bytes: Buffer.byteLength(current.payload),
      build,
    };
    const archiveRelativePath = `versions/${artifact.version}/${build}--${artifact.token}/candidate.zip`;
    const versionedZip = path.join(f.root, archiveRelativePath);
    const slot = path.dirname(versionedZip);
    const identity = async (file: string) => {
      const { dev, ino } = await lstat(file, { bigint: true });
      return { dev: String(dev), ino: String(ino) };
    };
    await mkdir(slot, { recursive: true, mode: 0o700 });
    await rename(current.zip, versionedZip);
    await writeFile(
      path.join(slot, "owner-v1.json"),
      JSON.stringify({
        schemaVersion: 1,
        kind: "installed-version-archive",
        archiveRelativePath,
        artifact,
        deploymentIdentity: await identity(f.root),
        slotIdentity: await identity(slot),
        archiveIdentity: await identity(versionedZip),
      }),
      { mode: 0o600 },
    );
    const refs = path.join(f.root, "version-references-v1");
    await mkdir(refs, { mode: 0o700 });
    await writeFile(
      path.join(refs, `${artifact.token}.json`),
      JSON.stringify({
        schemaVersion: 1,
        kind: "installed-version-reference",
        artifact,
      }),
      { mode: 0o600 },
    );
    await expect(readFinalizedInstalledServiceRestart(f.home, running)).resolves.toEqual(
      current.input.pendingApproval,
    );

    const currentApproval = {
      schemaVersion: 1,
      approved: true,
      teamId: "ABCDEFGHIJ",
      bundleId: "sh.paseo.local",
      capability: current.input.pendingApproval.capability,
      candidateDigest: artifact.sha256,
      zipSha512: artifact.sha512,
    };
    const currentApprovalFile = path.join(f.root, "approved-update.json");
    await writeFile(currentApprovalFile, JSON.stringify(currentApproval), { mode: 0o600 });
    const listed = await inspectFinalizedHistoricalLegacyZips(current.input, async () => "idle");
    expect(listed.map(({ artifact: a }) => a.token)).toEqual([rollback.id.token]);
    expect(
      await inspectFinalizedHistoricalLegacyZips(current.input, async () => "unknown"),
    ).toEqual([]);
    expect(await readFile(rollback.zip, "utf8")).toBe(rollback.payload);
    expect(JSON.parse(await readFile(currentApprovalFile, "utf8"))).toEqual(currentApproval);

    const newer = await advance(3, "8.0.0");
    expect(await finalizeCompletedInstalledUpdate(newer.input)).toBe(true);
    const installed = await advance(4, "4.0.0");
    expect(await finalizeCompletedInstalledUpdate(installed.input)).toBe(true);
    // Walk through a previously installed higher build without reclaiming it;
    // the equal/lower archived builds behind it qualify.
    expect(
      (await listInstalledRetentionCandidates(installed.input)).map((item) => item.retired.token),
    ).toEqual([current.id.token, rollback.id.token, f.hold.token]);
    expect(
      await recordInstalledRetentionEligibility(installed.input, installed.id.token),
    ).toBeNull();
    expect(await recordInstalledRetentionEligibility(installed.input, newer.id.token)).toBeNull();
    expect(await recordInstalledRetentionEligibility(installed.input, "f".repeat(32))).toBeNull();
    expect(await recordInstalledRetentionEligibility(installed.input, current.id.token)).toEqual({
      schemaVersion: 1,
      current: installed.id,
      retired: current.id,
    });
    expect(await recordInstalledRetentionEligibility(installed.input, rollback.id.token)).toEqual({
      schemaVersion: 1,
      current: installed.id,
      retired: rollback.id,
    });
    expect(await readdir(catalog)).toEqual(
      expect.arrayContaining([
        `${installed.id.token}--${current.id.token}.json`,
        `${installed.id.token}--${rollback.id.token}.json`,
      ]),
    );
    expect(await readFile(newer.zip, "utf8")).toBe(newer.payload);
    expect(await readFile(installed.zip, "utf8")).toBe(installed.payload);
    const olderProof = path.join(
      f.root,
      "completed-daemon-updates-v1",
      rollback.id.token,
      "finalization-v1.json",
    );
    await writeFile(olderProof, "{}");
    const uncertain: unknown[] = [];
    expect(
      (
        await listInstalledRetentionCandidates(installed.input, (error) => uncertain.push(error))
      ).map((item) => item.retired.token),
    ).toEqual([current.id.token]);
    expect(uncertain).toHaveLength(1);
    expect(await recordInstalledRetentionEligibility(installed.input, current.id.token)).toEqual({
      schemaVersion: 1,
      current: installed.id,
      retired: current.id,
    });
    await expect(
      recordInstalledRetentionEligibility(installed.input, rollback.id.token),
    ).rejects.toThrow();
  });
});

test("finalization preserves immutable proof, empties only the completed slot and is repeatable", async () => {
  await fixture(async (f) => {
    expect(await finalizeCompletedInstalledUpdate(f.input)).toBe(true);
    expect(await readdir(f.active)).toEqual([]);
    expect((await readFinalizedInstalledHandoff(f.home)).receipt).toEqual(f.receipt);
    expect(await finalizeCompletedInstalledUpdate(f.input)).toBe(false);
    expect(JSON.parse(await readFile(path.join(f.root, "daemon.json"), "utf8")).pid).toBe(
      f.current.pid,
    );
  });
});
test.each([
  "lock",
  "incomplete",
  "commit",
  "registration",
  "live",
  "signature",
  "unknown",
  "maintenance",
  "provision",
])("preserves %s evidence and refuses reconciliation", async (kind) => {
  await fixture(async (f) => {
    if (kind === "lock") await mkdir(path.join(f.active, "handoff.lock"), { mode: 0o700 });
    if (kind === "incomplete") await rm(path.join(f.active, "receipt.json"));
    if (kind === "commit")
      await f.write("native-commit.json", {
        schemaVersion: 1,
        token: "foreign",
        revision: f.hold.nextRevision,
      });
    if (kind === "registration") await f.write("daemon.json", {}, f.root);
    if (kind === "live") f.input.readLive = async () => ({ ...f.current, pid: 999 });
    if (kind === "signature")
      f.input.verifyCurrent = async () => {
        throw Error("unsigned");
      };
    if (kind === "unknown") await f.write("unknown.json", {});
    if (kind === "maintenance") await mkdir(path.join(f.root, "maintenance-v1"), { mode: 0o700 });
    if (kind === "provision") await mkdir(path.join(f.root, "provision.lock"), { mode: 0o700 });
    const names = (await readdir(f.active)).sort();
    const hold = await readFile(path.join(f.active, "hold.json"));
    await expect(finalizeCompletedInstalledUpdate(f.input)).rejects.toThrow();
    expect((await readdir(f.active)).sort()).toEqual(names);
    expect(await readFile(path.join(f.active, "hold.json"))).toEqual(hold);
    await expect(readFile(path.join(f.root, "applied-handoff-v1.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

test("concurrent completion attempts have one owner and retain the same proof", async () => {
  await fixture(async (f) => {
    const results = await Promise.allSettled([
      finalizeCompletedInstalledUpdate(f.input),
      finalizeCompletedInstalledUpdate(f.input),
    ]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((await readFinalizedInstalledHandoff(f.home)).receipt).toEqual(f.receipt);
    expect(await readdir(f.active)).toEqual([]);
  });
});

const intentFile = (f: Awaited<ReturnType<typeof setup>>) =>
  path.join(f.root, "installed-finalization-v1.json");
const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const recoveryPorts = { assertRecoverySafe: async () => {} };
async function interrupt(
  f: Awaited<ReturnType<typeof setup>>,
  phase: string,
  resumeDigest?: string,
) {
  const moduleUrl = new URL("./installed-update-finalization.ts", import.meta.url).href;
  const code = `
    import {readFile} from 'node:fs/promises';
    import {createHash} from 'node:crypto';
    import {finalizeCompletedInstalledUpdate} from ${JSON.stringify(moduleUrl)};
    const c=JSON.parse(process.env.FINALIZATION_CRASH_CASE);
    let intentDigest=c.resumeDigest;
    await finalizeCompletedInstalledUpdate({
      ...c.input, verifyCurrent: async()=>{}, readLive: async()=>c.current,
      ...(c.resumeDigest ? {resumeDigest:c.resumeDigest}:{}),
    }, {assertRecoverySafe:async()=>{}, checkpoint:async(phase)=>{
      try { intentDigest=createHash('sha256').update(await readFile(c.intentFile)).digest('hex'); }
      catch(e) {if(e.code!=='ENOENT')throw e;}
      if(phase===c.phase) {setInterval(()=>{},1000);process.send({phase,intentDigest}); await new Promise(()=>{});}
    }});
  `;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", code],
    {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      env: {
        ...process.env,
        FINALIZATION_CRASH_CASE: JSON.stringify({
          input: {
            userHome: f.home,
            runningRevision: f.input.runningRevision,
            runningVersion: f.input.runningVersion,
          },
          current: f.current,
          phase,
          resumeDigest,
          intentFile: intentFile(f),
        }),
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (bytes) => {
    stderr += bytes.toString();
  });
  try {
    const message = await new Promise<{ phase: string; intentDigest: string }>(
      (resolve, reject) => {
        child.once("message", (payload) =>
          resolve(payload as { phase: string; intentDigest: string }),
        );
        child.once("error", reject);
        child.once("exit", (exitCode) =>
          reject(Error(`Crash fixture exited ${exitCode}: ${stderr}`)),
        );
      },
    );
    expect(message.phase).toBe(phase);
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    return message.intentDigest;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  }
}

test.each([
  "intent-linked",
  "intent",
  "intent-source-released",
  "before-provision",
  "provision-linked",
  "provision",
  "before-handoff",
  "handoff-linked",
  "handoff",
  "before-pointer",
  "pointer",
  "before-move",
  "moved",
  "before-active",
  "active",
  "before-commit",
  "commit-linked",
  "committed",
  "before-handoff-release-intent",
  "handoff-release-intent",
  "before-handoff-release",
  "handoff-released",
  "before-provision-release-intent",
  "provision-release-intent",
  "before-provision-release",
  "provision-released",
  "stage-handoff-released",
  "stage-release-handoff-released",
  "stage-provision-released",
  "stage-release-provision-released",
  "stage-released",
  "before-intent-release",
  "finished",
])(
  "explicitly resumes the exact transaction after an actual process crash at %s",
  async (phase) => {
    await fixture(async (f) => {
      const reviewed = await interrupt(f, phase);
      const receiptBytes = JSON.stringify(f.receipt);
      if (phase !== "finished") {
        await expect(finalizeCompletedInstalledUpdate(f.input)).rejects.toThrow(/resumeDigest/);
        await expect(
          finalizeCompletedInstalledUpdate({ ...f.input, connectionOnly: true }),
        ).rejects.toThrow(/resumeDigest/);
        await expect(readFinalizedInstalledHandoff(f.home)).rejects.toThrow(/resumeDigest/);
      }
      await finalizeCompletedInstalledUpdate({ ...f.input, resumeDigest: reviewed }, recoveryPorts);
      const saved = await readFinalizedInstalledHandoff(f.home);
      expect(saved.receipt).toEqual(f.receipt);
      expect(await readFile(path.join(saved.directory, "receipt.json"), "utf8")).toBe(receiptBytes);
      expect(await readdir(f.active)).toEqual([]);
      expect((await readdir(f.root)).sort()).not.toContain("provision.lock");
      expect((await readdir(f.root)).sort()).not.toContain("installed-finalization-v1.json");
      await expect(
        finalizeCompletedInstalledUpdate(
          { ...f.input, resumeDigest: "f".repeat(64) },
          recoveryPorts,
        ),
      ).rejects.toThrow("matching completed");
      expect(
        await finalizeCompletedInstalledUpdate(
          { ...f.input, resumeDigest: reviewed },
          recoveryPorts,
        ),
      ).toBe(false);
    });
  },
);

test.each([
  "before-owner-claim",
  ...["opened", "written", "synced"].map((phase) => `claim-stage-${phase}`),
  "owner-claim-linked",
  "owner-claimed",
  "before-owner-release",
  "owner-released",
])("resumes an interrupted explicit recovery at %s", async (phase) => {
  await fixture(async (f) => {
    const reviewed = await interrupt(f, "pointer");
    expect(await interrupt(f, phase, reviewed)).toBe(reviewed);
    await finalizeCompletedInstalledUpdate({ ...f.input, resumeDigest: reviewed }, recoveryPorts);
    expect((await readFinalizedInstalledHandoff(f.home)).receipt).toEqual(f.receipt);
    expect(
      await finalizeCompletedInstalledUpdate({ ...f.input, resumeDigest: reviewed }, recoveryPorts),
    ).toBe(false);
  });
});

test.each([
  ["source", "intent"],
  ["destination", "moved"],
  ["parent", "pointer"],
  ["active", "active"],
  ["handoff", "active"],
  ["provision", "handoff-released"],
  ["pointer", "pointer"],
  ["record", "moved"],
])("refuses a substituted %s without deleting foreign state", async (kind, phase) => {
  await fixture(async (f) => {
    const reviewed = await interrupt(f, phase);
    const archived = path.join(f.root, "completed-daemon-updates-v1", f.hold.token);
    const target = (
      {
        source: f.active,
        destination: archived,
        parent: path.join(f.root, "completed-daemon-updates-v1"),
        active: f.active,
        handoff: path.join(archived, "handoff.lock"),
        provision: path.join(f.root, "provision.lock"),
        pointer: path.join(f.root, "applied-handoff-v1.json"),
        record: path.join(archived, "receipt.json"),
      } as Record<string, string>
    )[kind]!;
    const backup = path.join(f.home, "retained-original");
    await rename(target, backup);
    if (kind === "pointer" || kind === "record")
      await writeFile(target, await readFile(backup), { mode: 0o600 });
    else await mkdir(target, { mode: 0o700 });
    await expect(
      finalizeCompletedInstalledUpdate({ ...f.input, resumeDigest: reviewed }, recoveryPorts),
    ).rejects.toThrow(/changed|identity|slot|Untrusted|not a file/);
    expect(await readFile(intentFile(f), "utf8").then(digest)).toBe(reviewed);
    expect(await readdir(f.home)).toContain("retained-original");
    if (kind === "pointer" || kind === "record")
      expect(await readFile(target)).toEqual(await readFile(backup));
    else expect(await readdir(target)).toEqual([]);
  });
});

test("explicit recovery needs the reviewed digest, exact former owner and idle-consumer proof", async () => {
  await fixture(async (f) => {
    const reviewed = await interrupt(f, "pointer");
    await expect(
      finalizeCompletedInstalledUpdate({ ...f.input, resumeDigest: "f".repeat(64) }, recoveryPorts),
    ).rejects.toThrow("digest");
    await expect(
      finalizeCompletedInstalledUpdate({ ...f.input, resumeDigest: reviewed }),
    ).rejects.toThrow("consumer");
    await expect(
      finalizeCompletedInstalledUpdate(
        { ...f.input, resumeDigest: reviewed },
        {
          assertRecoverySafe: async () => {
            throw Error("consumer busy");
          },
        },
      ),
    ).rejects.toThrow("consumer busy");
    const original = JSON.parse(await readFile(intentFile(f), "utf8")).owner;
    await expect(
      finalizeCompletedInstalledUpdate(
        { ...f.input, resumeDigest: reviewed },
        {
          ...recoveryPorts,
          processes: {
            inspect: async () => ({
              status: "alive",
              snapshot: { ...original, startedAt: "reused" },
            }),
          },
        },
      ),
    ).rejects.toThrow("reused");
    expect(await readFile(intentFile(f), "utf8").then(digest)).toBe(reviewed);
    await finalizeCompletedInstalledUpdate({ ...f.input, resumeDigest: reviewed }, recoveryPorts);
  });
});

test.each([false, true])(
  "connection-only startup preserves historical identity when retained=%s",
  async (archived) => {
    await fixture(async (f) => {
      if (archived) await finalizeCompletedInstalledUpdate(f.input);
      const location = archived
        ? path.join(f.root, "completed-daemon-updates-v1", f.hold.token)
        : f.active;
      const bytes = await readFile(path.join(location, "receipt.json"), "utf8");
      for (const live of [null, { ...f.current, pid: 999, startedAt: "restarted" }]) {
        f.input.readLive = async () => live as typeof f.current;
        const record = live ?? f.current;
        const { uid: _uid, ...fields } = record;
        await f.write("daemon.json", { schemaVersion: 1, approved: true, ...fields }, f.root);
        expect(
          await finalizeCompletedInstalledUpdate({
            ...f.input,
            connectionOnly: true,
            requireCompletion: true,
          }),
        ).toBe(false);
        await expect(finalizeCompletedInstalledUpdate(f.input)).rejects.toThrow(
          /live registration/,
        );
        expect(await readFile(path.join(location, "receipt.json"), "utf8")).toBe(bytes);
      }
    });
  },
);

test.each(["unknown", "incomplete", "foreign", "provision"])(
  "connection-only validation refuses %s state",
  async (kind) => {
    await fixture(async (f) => {
      if (kind === "unknown") await f.write("notes.json", {});
      if (kind === "incomplete") await rm(path.join(f.active, "stopped.json"));
      if (kind === "foreign")
        f.input.readLive = async () => ({ ...f.current, serverId: "foreign" });
      if (kind === "provision") await mkdir(path.join(f.root, "provision.lock"), { mode: 0o700 });
      await expect(
        finalizeCompletedInstalledUpdate({ ...f.input, connectionOnly: true }),
      ).rejects.toThrow();
      expect(await readFile(path.join(f.active, "receipt.json"), "utf8")).toBe(
        JSON.stringify(f.receipt),
      );
    });
  },
);

test.each(["claim", "takeover"])("preserves unknown %s during explicit recovery", async (kind) => {
  await fixture(async (f) => {
    const reviewed = await interrupt(f, "pointer");
    const file = path.join(
      f.root,
      kind === "claim"
        ? "installed-finalization-resume.lock"
        : "installed-finalization-resume.lock.takeover",
    );
    const bytes =
      kind === "claim"
        ? JSON.stringify({ digest: "f".repeat(64), token: "foreign" })
        : "unknown owner";
    await writeFile(file, bytes, { mode: 0o600 });
    await expect(
      finalizeCompletedInstalledUpdate({ ...f.input, resumeDigest: reviewed }, recoveryPorts),
    ).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(bytes);
    expect(await readFile(intentFile(f), "utf8").then(digest)).toBe(reviewed);
  });
});

test.each([
  "before-takeover-claim",
  ...["opened", "written", "synced"].map((phase) => `takeover-stage-${phase}`),
  "takeover-linked",
  "takeover-claimed",
  "before-takeover-release",
  "takeover-released",
])("recovers exact interrupted owner takeover at %s", async (phase) => {
  await fixture(async (f) => {
    const reviewed = await interrupt(f, "pointer");
    await interrupt(f, "owner-claimed", reviewed);
    await interrupt(f, phase, reviewed);
    await finalizeCompletedInstalledUpdate({ ...f.input, resumeDigest: reviewed }, recoveryPorts);
    expect((await readFinalizedInstalledHandoff(f.home)).receipt).toEqual(f.receipt);
    expect(
      await finalizeCompletedInstalledUpdate({ ...f.input, resumeDigest: reviewed }, recoveryPorts),
    ).toBe(false);
  });
});

const preIntentPhases = [
  "stage-created",
  "stage-active-created",
  "before-intent-publication",
  ...[
    "stage-handoff",
    "stage-provision",
    "stage-pointer",
    "stage-release-handoff",
    "stage-release-provision",
    "stage-intent",
  ].flatMap((role) => [`${role}-opened`, `${role}-written`, `${role}-synced`]),
];
test.each(preIntentPhases)(
  "pre-intent death at %s leaves no shared authority lock or false Busy",
  async (phase) => {
    await fixture(async (f) => {
      const before = await readFile(path.join(f.active, "receipt.json"), "utf8");
      expect(await interrupt(f, phase)).toBeUndefined();
      await expect(readFile(path.join(f.root, "provision.lock"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(readFile(path.join(f.active, "handoff.lock"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(readFile(intentFile(f))).rejects.toMatchObject({ code: "ENOENT" });
      const stages = (await readdir(f.root)).filter((name) => name.startsWith(".finalization-"));
      expect(stages).toHaveLength(1);
      expect(await finalizeCompletedInstalledUpdate(f.input)).toBe(true);
      expect(await readdir(f.root)).toContain(stages[0]); // Unknown pre-intent residue is never swept.
      expect(
        await readFile(
          path.join((await readFinalizedInstalledHandoff(f.home)).directory, "receipt.json"),
          "utf8",
        ),
      ).toBe(before);
    });
  },
);
async function provisionReplacement(f: Awaited<ReturnType<typeof setup>>, replacement = f.current) {
  const { provisionInstalledDaemon } =
    await import("../../../../scripts/provision-installed-daemon.mjs");
  return provisionInstalledDaemon(
    {
      home: f.current.home,
      userHome: f.home,
      version: f.current.version,
      approve: true,
      replace: true,
    },
    async () => ({
      instance: replacement,
      status: { ...replacement, localDaemon: "running", daemonVersion: replacement.version },
    }),
  );
}
test("real provision writers are excluded through commit and new work after release is preserved", async () => {
  await fixture(async (f) => {
    const original = await readFile(path.join(f.root, "daemon.json"), "utf8");
    const nextApproval = { schemaVersion: 1, candidateDigest: "f".repeat(64) };
    const observer = observeInstalledUpdateControl({
      userHome: f.home,
      expected: f.current,
      ownsInstance: async () => true,
      pollMs: 0,
      publish: async (guard) => {
        await guard.assertAuthority();
        await writeFile(path.join(f.active, "approval.json"), JSON.stringify(nextApproval), {
          mode: 0o600,
        });
        return { close: async () => {} };
      },
    });
    try {
      const result = await finalizeCompletedInstalledUpdate(f.input, {
        checkpoint: async (phase) => {
          if (phase === "committed") {
            await expect(provisionReplacement(f)).rejects.toMatchObject({ code: "EEXIST" });
            expect(await observer.poll()).toBe(false);
            expect(await readFile(path.join(f.root, "daemon.json"), "utf8")).toBe(original);
          }
          if (phase === "provision-released") {
            expect(await observer.poll()).toBe(true);
            await provisionReplacement(f, { ...f.current, pid: 999, startedAt: "new work" });
          }
        },
      });
      expect(result).toBe(true);
      expect(JSON.parse(await readFile(path.join(f.root, "daemon.json"), "utf8")).pid).toBe(999);
      expect(await readFile(path.join(f.active, "approval.json"), "utf8")).toBe(
        JSON.stringify(nextApproval),
      );
      expect((await readFinalizedInstalledHandoff(f.home)).receipt).toEqual(f.receipt);
    } finally {
      await observer.close();
    }
  });
});
test("post-release crash resumes only private cleanup after legitimate provisioning changed active and registration", async () => {
  await fixture(async (f) => {
    const reviewed = await interrupt(f, "provision-released");
    const replacement = { ...f.current, pid: 999, startedAt: "new work" };
    await provisionReplacement(f, replacement);
    const pending = JSON.stringify({ newOffer: true });
    await writeFile(path.join(f.active, "approval.json"), pending, { mode: 0o600 });
    const registration = await readFile(path.join(f.root, "daemon.json"), "utf8");
    f.input.readLive = async () => replacement;
    await finalizeCompletedInstalledUpdate({ ...f.input, resumeDigest: reviewed }, recoveryPorts);
    expect(await readFile(path.join(f.root, "daemon.json"), "utf8")).toBe(registration);
    expect(await readFile(path.join(f.active, "approval.json"), "utf8")).toBe(pending);
    expect((await readFinalizedInstalledHandoff(f.home)).receipt).toEqual(f.receipt);
    expect(
      await finalizeCompletedInstalledUpdate({ ...f.input, resumeDigest: reviewed }, recoveryPorts),
    ).toBe(false);
  });
});

// Completed replay also owns/reconciles its guard after the root intent is gone.
test.each(["claim-stage-opened", "claim-stage-written", "claim-stage-synced"])(
  "reconciles completed replay takeover after old claim removal at %s",
  async (phase) => {
    await fixture(async (f) => {
      const reviewed = await interrupt(f, "pointer");
      await interrupt(f, "finished", reviewed);
      await interrupt(f, phase, reviewed);
      await expect(
        lstat(path.join(f.root, "installed-finalization-resume.lock")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        await lstat(path.join(f.root, "installed-finalization-resume.lock.takeover")),
      ).toBeTruthy();
      expect(
        await finalizeCompletedInstalledUpdate(
          { ...f.input, resumeDigest: reviewed },
          recoveryPorts,
        ),
      ).toBe(false);
      expect((await readFinalizedInstalledHandoff(f.home)).receipt).toEqual(f.receipt);
      await expect(
        lstat(path.join(f.root, "installed-finalization-resume.lock.takeover")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    });
  },
);

async function completedControl(
  dir: string,
  receipt: Awaited<ReturnType<typeof setup>>["receipt"],
  extra: Record<string, unknown> = {},
  installedExchange?: {
    parent: { dev: string; ino: string };
    candidate: { dev: string; ino: string };
  },
  executor = { pid: 2147483647, startedAt: "known departed fixture", executable: "/fixture" },
) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await mkdir(path.join(dir, "journal"), { mode: 0o700 });
  await mkdir(path.join(dir, "owner.lock"), { mode: 0o700 });
  const plan = {
    candidate: { revision: receipt.revision, version: receipt.instance.version },
    approval: { capability: { token: receipt.token } },
    ...extra,
  };
  const candidate = plan.candidate;
  const bytes = JSON.stringify(plan),
    controlDigest = digest(bytes);
  const stage = path.join(dir, `.acquire-${"d".repeat(64)}`);
  await mkdir(stage, { mode: 0o700 });
  const stageInfo = await lstat(stage),
    ownerInfo = await lstat(path.join(dir, "owner.lock"));
  const ids = {
    provision: { dev: 1, ino: 2 },
    handoff: { dev: 1, ino: 3 },
    activation: { dev: 1, ino: 4 },
  };
  const owner = {
    executor,
    marker: { candidateToken: receipt.token, planDigest: controlDigest },
    ...ids,
  };
  const acquired = {
    schemaVersion: 1,
    digest: controlDigest,
    nonce: "d".repeat(64),
    stage: { dev: stageInfo.dev, ino: stageInfo.ino },
    executor: owner.executor,
    ownerHash: digest(
      JSON.stringify({
        executor: owner.executor,
        marker: owner.marker,
        provision: owner.provision,
        handoff: owner.handoff,
      }),
    ),
    keyHash: digest("fixture-key"),
    locks: {
      owner: { dev: ownerInfo.dev, ino: ownerInfo.ino },
      provision: ids.provision,
      handoff: ids.handoff,
    },
  };
  await writeFile(path.join(dir, "owner.lock/key.pem"), "fixture-key", { mode: 0o600 });
  const records: Record<string, unknown> = {
    "approved-plan.json": plan,
    "plan.json": plan,
    "ready.json": { schemaVersion: 1, digest: controlDigest, candidate, receipt },
    "owner.lock/owner.json": owner,
    "acquisition-intent.json": acquired,
    "acquisition-complete.json": {
      schemaVersion: 1,
      digest: controlDigest,
      intentHash: digest(JSON.stringify(acquired)),
    },
    "activation-intent.json": {
      schemaVersion: 1,
      digest: controlDigest,
      bytes: JSON.stringify(owner.marker),
    },
    "release-intent.json": {
      schemaVersion: 1,
      digest: controlDigest,
      marker: { bytes: JSON.stringify(owner.marker), ...ids.activation },
      provision: ids.provision,
      handoff: ids.handoff,
    },
  };
  const exchange = extra.appReplacement === "atomic-exchange-v1";
  if (exchange) {
    const intent = {
      schemaVersion: 1,
      purpose: "installed-app-exchange",
      digest: controlDigest,
      parent: installedExchange?.parent ?? { dev: "1", ino: "2" },
      original: { dev: installedExchange?.parent.dev ?? "1", ino: "3" },
      candidate: installedExchange?.candidate ?? { dev: "1", ino: "4" },
    };
    records["app-exchange-intent.json"] = intent;
    records["app-exchange-committed.json"] = {
      schemaVersion: 1,
      digest: controlDigest,
      intentSha256: digest(JSON.stringify(intent)),
      repairSource: { dev: "1", ino: "5" },
    };
  }
  const phases = [
    "prepared",
    "fenced",
    "stopped",
    "archived",
    exchange ? "exchange-prepared" : "backed-up",
    "installed",
    "published",
    "started",
    "registered",
    "ready",
    "complete",
    "released",
  ];
  for (const [index, phase] of phases.entries())
    records[`journal/${String(index).padStart(2, "0")}-${phase}.json`] = {
      schemaVersion: 1,
      digest: controlDigest,
      phase,
    };
  for (const [name, value] of Object.entries(records))
    await writeFile(path.join(dir, name), JSON.stringify(value), { mode: 0o600 });
}
test("accepts exact finalized atomic exchange proof, refuses a missing or substituted witness", async () => {
  await fixture(async (f) => {
    const control = path.join(f.root, "maintenance-transactions-v1", f.receipt.token);
    await completedControl(control, f.receipt, { appReplacement: "atomic-exchange-v1" });
    await assertInstalledMaintenanceDestination(f.home, "1".repeat(32), f.receipt);
    const file = path.join(control, "app-exchange-committed.json");
    const contents = await readFile(file, "utf8");
    await rm(file);
    await expect(
      assertInstalledMaintenanceDestination(f.home, "1".repeat(32), f.receipt),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(
      file,
      JSON.stringify({ ...JSON.parse(contents), repairSource: { dev: "1", ino: "4" } }),
      { mode: 0o600 },
    );
    await expect(
      assertInstalledMaintenanceDestination(f.home, "1".repeat(32), f.receipt),
    ).rejects.toThrow("app exchange proof changed");
  });
});

async function controlSnapshot(dir: string): Promise<unknown> {
  const result: Record<string, unknown> = {};
  for (const name of ["", ...(await readdir(dir, { recursive: true })).sort()]) {
    const file = path.join(dir, name),
      s = await lstat(file);
    result[name] = {
      dev: s.dev,
      ino: s.ino,
      mode: s.mode,
      bytes: s.isFile() ? await readFile(file, "utf8") : null,
    };
  }
  return result;
}
test("two token controls preserve exact legacy completion bytes/inodes/modes and finalizer selects exact proof", async () => {
  await fixture(async (f) => {
    const legacy = path.join(f.root, "maintenance-v1"),
      catalog = path.join(f.root, "maintenance-transactions-v1");
    await completedControl(legacy, f.receipt);
    const before = await controlSnapshot(legacy);
    const second = { ...f.receipt, token: "e".repeat(32), revision: "f".repeat(40) };
    await assertInstalledMaintenanceDestination(f.home, second.token, f.receipt);
    await completedControl(path.join(catalog, second.token), second);
    await assertInstalledMaintenanceDestination(f.home, "1".repeat(32), second);
    expect(await controlSnapshot(legacy)).toEqual(before);
    expect(await finalizeCompletedInstalledUpdate(f.input)).toBe(true);
    expect(await finalizeCompletedInstalledUpdate(f.input)).toBe(false);
    expect(await controlSnapshot(legacy)).toEqual(before);
    const changed = { ...second, instance: { ...second.instance, pid: 99 } };
    await expect(
      assertInstalledMaintenanceDestination(f.home, "2".repeat(32), changed),
    ).rejects.toThrow(/receipt changed/);
  });
});
test.each([false, true])(
  "reads the exact finalized predecessor audit with stranded=%s",
  async (includeStranded) => {
    await fixture(async (f) => {
      const control = path.join(f.root, "maintenance-transactions-v1", f.receipt.token);
      const former = "d".repeat(32);
      const previous = { token: former };
      const previousOffer = {
        dev: 1,
        ino: 2,
        bytes: JSON.stringify({ capability: { token: former } }),
      };
      const stranded = includeStranded
        ? {
            interruptedToken: "d3192819c69cda59579fca72ded72a66",
            interruptedDigest: "a0548a95d932eb8b58c803af9f7bcac9ef190763bb19e656d29f03202c41f081",
            reviewedRecovery: "e".repeat(64),
          }
        : undefined;
      await completedControl(control, f.receipt, {
        previous,
        previousOffer,
        precommit: { finalized: true, previousApproval: null },
        ...(stranded ? { stranded } : {}),
      });
      const archive = path.join(f.root, "finalized-maintenance-successors-v1");
      await mkdir(archive, { mode: 0o700 });
      const audit = path.join(archive, `${former}-${f.receipt.token}.json`);
      const expected = {
        schemaVersion: 1,
        reason: "successor-of-finalized-install",
        digest: digest(await readFile(path.join(control, "plan.json"), "utf8")),
        successorToken: f.receipt.token,
        offer: previousOffer,
        stagedApproval: null,
        archivedAppliedToken: previous.token,
        ...(stranded ? { stranded } : {}),
      };
      await writeFile(audit, JSON.stringify(expected), { mode: 0o600 });
      await assertInstalledMaintenanceDestination(f.home, "1".repeat(32), f.receipt);
      await writeFile(audit, JSON.stringify({ ...expected, reason: "superseded-before-commit" }));
      await expect(
        assertInstalledMaintenanceDestination(f.home, "1".repeat(32), f.receipt),
      ).rejects.toThrow("predecessor offer evidence changed");
    });
  },
);
test.each(["unknown", "symlink", "hardlink", "incomplete", "duplicate", "foreign-token"])(
  "next control inspection refuses %s before creating destination",
  async (kind) => {
    await fixture(async (f) => {
      const { link } = await import("node:fs/promises");
      const legacy = path.join(f.root, "maintenance-v1"),
        catalog = path.join(f.root, "maintenance-transactions-v1");
      await completedControl(legacy, f.receipt);
      if (kind === "unknown")
        await writeFile(path.join(legacy, "private-notes"), "retain", { mode: 0o600 });
      if (kind === "symlink") await symlink(legacy, catalog);
      if (kind === "hardlink")
        await link(path.join(legacy, "ready.json"), path.join(f.home, "retained-link"));
      if (kind === "incomplete") await rm(path.join(legacy, "journal/11-released.json"));
      if (kind === "duplicate")
        await completedControl(path.join(catalog, f.receipt.token), f.receipt);
      if (kind === "foreign-token")
        await completedControl(path.join(catalog, "e".repeat(32)), f.receipt);
      await expect(
        assertInstalledMaintenanceDestination(f.home, "1".repeat(32), f.receipt),
      ).rejects.toThrow();
      await expect(lstat(path.join(catalog, "1".repeat(32)))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  },
);
test("an older released owner PID does not block startup or the next install", async () => {
  await fixture(async (f) => {
    const catalog = path.join(f.root, "maintenance-transactions-v1");
    const historical = { ...f.receipt, token: "e".repeat(32), revision: "f".repeat(40) };
    const reused = { pid: process.pid, startedAt: "old process", executable: "/fixture/Paseo" };
    const historicControl = path.join(catalog, historical.token);
    await completedControl(historicControl, historical, {}, undefined, reused);
    await completedControl(path.join(catalog, f.receipt.token), f.receipt);
    await expect(
      assertInstalledMaintenanceDestination(f.home, "1".repeat(32), f.receipt),
    ).resolves.toBeUndefined();
    await expect(
      finalizeCompletedInstalledUpdate({ ...f.input, startupReceiptOnly: true }),
    ).resolves.toBe(true);
    expect(await readdir(historicControl)).toContain("release-intent.json");
  });
});

test("startup still rejects an active executor on the exact current release", async () => {
  await fixture(async (f) => {
    const exact = path.join(f.root, "maintenance-transactions-v1", f.receipt.token);
    const active = {
      pid: process.pid,
      startedAt: "still present fixture",
      executable: "/fixture/Paseo",
    };
    await completedControl(exact, f.receipt, {}, undefined, active);
    await expect(
      finalizeCompletedInstalledUpdate({ ...f.input, startupReceiptOnly: true }),
    ).rejects.toThrow("Historical maintenance owner is present or uncertain");
    expect(await readdir(f.active)).toContain("hold.json");
  });
});

test("a recycled executor PID does not invalidate an already finalized startup receipt", async () => {
  await fixture(async (f) => {
    await expect(finalizeCompletedInstalledUpdate(f.input)).resolves.toBe(true);
    const exact = path.join(f.root, "maintenance-transactions-v1", f.receipt.token);
    const reused = { pid: process.pid, startedAt: "old process", executable: "/fixture/Paseo" };
    await completedControl(exact, f.receipt, {}, undefined, reused);
    const input = {
      ...f.input,
      connectionOnly: true,
      startupReceiptOnly: true as const,
      readLive: async () => null,
    };
    await expect(finalizeCompletedInstalledUpdate(input)).resolves.toBe(false);
    expect(await readdir(f.active)).toEqual([]);
  });
});

test("archives only a fully released exact native handoff after its registered daemon exited", async () => {
  await fixture(async (f) => {
    const control = path.join(f.root, "maintenance-transactions-v1", f.receipt.token);
    await completedControl(control, f.receipt);
    const planDigest = digest(await readFile(path.join(control, "plan.json"), "utf8"));
    const offline = {
      ...f.input,
      readLive: async () => null,
      releasedOfflineRecovery: { token: f.receipt.token, planDigest },
    };
    let status: "not-found" | "error" = "not-found";
    const ports = {
      assertRecoverySafe: async () => {},
      processes: {
        inspect: async (pid: number) => {
          if (pid === process.pid)
            return {
              status: "alive" as const,
              snapshot: {
                pid,
                startedAt: "current",
                commandLine: "/fixture",
              },
            };
          return status === "error" ? { status, error: new Error("unavailable") } : { status };
        },
      },
    };
    const before = await readFile(path.join(f.root, "daemon.json"), "utf8");
    await expect(inspectReleasedOfflineCompletion(offline, {})).rejects.toThrow(
      "stopped registered daemon",
    );
    await expect(
      inspectReleasedOfflineCompletion(
        {
          ...offline,
          releasedOfflineRecovery: {
            ...offline.releasedOfflineRecovery,
            planDigest: "f".repeat(64),
          },
        },
        ports,
      ),
    ).rejects.toThrow("Exact released offline");
    status = "error";
    await expect(inspectReleasedOfflineCompletion(offline, ports)).rejects.toThrow(
      "stopped registered daemon",
    );
    status = "not-found";
    await expect(inspectReleasedOfflineCompletion(offline, ports)).resolves.toEqual(f.receipt);
    const startup = await resolveStartupReleasedOfflineCompletion(
      { ...f.input, readLive: async () => null },
      f.receipt.token,
      ports,
    );
    expect(startup).toMatchObject({ releasedOfflineRecovery: offline.releasedOfflineRecovery });
    expect(await readdir(f.active)).toContain("hold.json");
    expect(await finalizeCompletedInstalledUpdate(startup!, ports)).toBe(true);
    expect(await readdir(f.active)).toEqual([]);
    expect(await readFile(path.join(f.root, "daemon.json"), "utf8")).toBe(before);
    const archived = path.join(f.root, "completed-daemon-updates-v1", f.receipt.token);
    expect(JSON.parse(await readFile(path.join(archived, "receipt.json"), "utf8"))).toEqual(
      f.receipt,
    );
  });
});

test("same-token new state is never adopted as an inspection or ambiguous legacy finalization", async () => {
  await fixture(async (f) => {
    await completedControl(path.join(f.root, "maintenance-v1"), f.receipt);
    await completedControl(
      path.join(f.root, "maintenance-transactions-v1", f.receipt.token),
      f.receipt,
    );
    await expect(finalizeCompletedInstalledUpdate(f.input)).rejects.toThrow(/Duplicate/);
    await expect(
      assertInstalledMaintenanceDestination(f.home, f.receipt.token, f.receipt),
    ).rejects.toThrow(/previous transaction/);
  });
});

test("new exact-token completion is authoritative while a different legacy history is retained", async () => {
  await fixture(async (f) => {
    const old = { ...f.receipt, token: "d".repeat(32), revision: "b".repeat(40), instance: f.old };
    await completedControl(path.join(f.root, "maintenance-v1"), old);
    const control = path.join(f.root, "maintenance-transactions-v1", f.receipt.token);
    await completedControl(control, f.receipt);
    const ready = JSON.parse(await readFile(path.join(control, "ready.json"), "utf8"));
    await writeFile(
      path.join(control, "ready.json"),
      JSON.stringify({ ...ready, receipt: { ...f.receipt, instance: { ...f.current, pid: 99 } } }),
      { mode: 0o600 },
    );
    await expect(finalizeCompletedInstalledUpdate(f.input)).rejects.toThrow(/receipt changed/);
    await writeFile(path.join(control, "ready.json"), JSON.stringify(ready), { mode: 0o600 });
    expect(await finalizeCompletedInstalledUpdate(f.input)).toBe(true);
  });
});
test("completed recovered owner history remains exact and unknown history refuses", async () => {
  await fixture(async (f) => {
    const control = path.join(f.root, "maintenance-v1");
    await completedControl(control, f.receipt);
    const file = path.join(control, "owner.lock/owner.json"),
      bytes = await readFile(file, "utf8"),
      owner = JSON.parse(bytes),
      history = path.join(control, "owner.lock/owners");
    await mkdir(history, { mode: 0o700 });
    const name = createHash("sha256").update(bytes).digest("hex") + ".json";
    await writeFile(path.join(history, name), bytes, { mode: 0o600 });
    await writeFile(
      file,
      JSON.stringify({ ...owner, executor: { ...owner.executor, pid: 2147483646 } }),
      { mode: 0o600 },
    );
    await assertInstalledMaintenanceDestination(f.home, "1".repeat(32), f.receipt);
    await writeFile(path.join(history, "private-note"), "retain", { mode: 0o600 });
    await expect(
      assertInstalledMaintenanceDestination(f.home, "1".repeat(32), f.receipt),
    ).rejects.toThrow(/Unknown maintenance owner history/);
  });
});

test("reads released direct maintenance for only its exact live archive and installed app inode", async () => {
  await fixture(async (f) => {
    const archive = {
      token: f.receipt.token,
      revision: f.receipt.revision,
      version: f.receipt.instance.version,
      sha256: "d".repeat(64),
      sha512: "e".repeat(128),
    };
    const approval = {
      schemaVersion: 1,
      approved: true,
      teamId: "3S673N48Y4",
      bundleId: "sh.paseo.local",
      candidateDigest: archive.sha256,
      zipSha512: archive.sha512,
      capability: f.hold,
    };
    const parent = path.join(f.home, "Documents", "Paseo");
    const installed = path.join(parent, "Neko Agent.app");
    await mkdir(installed, { mode: 0o755, recursive: true });
    await chmod(installed, 0o755); // The signed bundle ships in this mode; do not depend on umask.
    const id = async (file: string) => {
      const info = await lstat(file);
      return { dev: String(info.dev), ino: String(info.ino) };
    };
    const former = "f".repeat(32);
    const previousOffer = {
      dev: 1,
      ino: 2,
      bytes: JSON.stringify({ capability: { token: former } }),
    };
    const control = path.join(f.root, "maintenance-transactions-v1", archive.token);
    const appIdentity = await id(installed);
    await completedControl(
      control,
      f.receipt,
      {
        purpose: "installed-maintenance",
        approval,
        previousOffer,
        previous: { token: former },
        precommit: { previousApproval: null },
        appReplacement: "atomic-exchange-v1",
        candidate: {
          revision: archive.revision,
          version: archive.version,
          digest: "1".repeat(64),
          asarSha256: "2".repeat(64),
        },
      },
      { parent: await id(parent), candidate: appIdentity },
    );
    const auditDir = path.join(f.root, "abandoned-daemon-updates-v1");
    await mkdir(auditDir, { mode: 0o700 });
    const planSha256 = digest(await readFile(path.join(control, "approved-plan.json"), "utf8"));
    await writeFile(
      path.join(auditDir, former + ".json"),
      JSON.stringify({
        schemaVersion: 1,
        reason: "superseded-before-commit",
        digest: planSha256,
        successorToken: archive.token,
        offer: previousOffer,
        stagedApproval: null,
        archivedAppliedToken: former,
      }),
      { mode: 0o600 },
    );
    await writeFile(path.join(f.root, "approved-update.json"), JSON.stringify(approval), {
      mode: 0o600,
    });
    await finalizeCompletedInstalledUpdate(f.input);
    const inspect = () =>
      readReleasedDirectMaintenanceArchiveAuthority(
        f.home,
        archive,
        async () => f.receipt.instance,
      );
    expect(await inspect()).toMatchObject({
      receipt: f.receipt,
      planSha256,
      installedAppIdentity: appIdentity,
    });
    const historical = { ...f.receipt, token: "8".repeat(32), instance: f.old };
    const historicalControl = path.join(f.root, "maintenance-v1");
    await completedControl(historicalControl, historical);
    async function remount(controlDir: string, differentInode = false) {
      const intentPath = path.join(controlDir, "acquisition-intent.json");
      const completePath = path.join(controlDir, "acquisition-complete.json");
      const original = await readFile(intentPath, "utf8");
      const originalComplete = await readFile(completePath, "utf8");
      const intent = JSON.parse(original);
      intent.stage.dev += 100;
      intent.locks.owner.dev += 100;
      if (differentInode) intent.stage.ino += 1;
      const bytes = JSON.stringify(intent);
      const complete = { ...JSON.parse(originalComplete), intentHash: digest(bytes) };
      await writeFile(intentPath, bytes);
      await writeFile(completePath, JSON.stringify(complete));
      return async () => {
        await writeFile(intentPath, original);
        await writeFile(completePath, originalComplete);
      };
    }
    const restoreHistorical = await remount(historicalControl);
    expect((await inspect()).receipt).toEqual(f.receipt);
    await restoreHistorical();
    const restoreMismatched = await remount(historicalControl, true);
    await expect(inspect()).rejects.toThrow("Finalization directory identity changed");
    await restoreMismatched();
    await remount(historicalControl);
    const restoreCurrent = await remount(control);
    await expect(inspect()).rejects.toThrow("Finalization directory identity changed");
    await restoreCurrent();
    await expect(
      readReleasedDirectMaintenanceArchiveAuthority(
        f.home,
        { ...archive, sha512: "0".repeat(128) },
        async () => f.receipt.instance,
      ),
    ).rejects.toThrow("authority does not match");
    await expect(
      readReleasedDirectMaintenanceArchiveAuthority(f.home, archive, async () => ({
        ...f.receipt.instance,
        pid: 777,
      })),
    ).rejects.toThrow("live daemon");
    // The held predecessor can be proven even though the approved pointer has
    // moved to a pending successor, and this fixture has no predecessor ZIP.
    await writeFile(
      path.join(f.root, "approved-update.json"),
      JSON.stringify({
        ...approval,
        capability: { ...f.hold, token: "9".repeat(32) },
      }),
      { mode: 0o600 },
    );
    const exactApprovalSha = digest(JSON.stringify(approval));
    let fences = 0;
    const inspectClosed = (sha = exactApprovalSha) =>
      readClosedDirectApprovalForSupersession(f.home, f.receipt, sha, async () => {
        fences += 1;
      });
    expect(await inspectClosed()).toEqual(approval);
    expect(fences).toBe(2);
    await expect(inspectClosed("0".repeat(64))).rejects.toThrow("sealed direct predecessor");
    let phase = 0;
    await expect(
      readClosedDirectApprovalForSupersession(f.home, f.receipt, exactApprovalSha, async () => {
        if (++phase > 1) throw Error("exact publisher fence changed");
      }),
    ).rejects.toThrow("exact publisher fence changed");
    await writeFile(path.join(f.root, "approved-update.json"), JSON.stringify(approval), {
      mode: 0o600,
    });
    await chmod(installed, 0o775);
    await expect(inspect()).rejects.toThrow("Untrusted installed app bundle directory");
    await expect(inspectClosed()).rejects.toThrow("Untrusted installed app bundle directory");
    await chmod(installed, 0o755);
    await chmod(control, 0o755);
    await expect(inspect()).rejects.toThrow("Untrusted completed update directory");
    await expect(inspectClosed()).rejects.toThrow("Untrusted completed update directory");
    await chmod(control, 0o700);
    // The final inode check uses the same bundle policy, and still rejects a
    // different directory even when the replacement itself is not writable.
    await expect(
      readReleasedDirectMaintenanceArchiveAuthority(f.home, archive, async () => {
        const parked = installed + ".mid-read";
        await rename(installed, parked);
        await mkdir(installed, { mode: 0o755 });
        return f.receipt.instance;
      }),
    ).rejects.toThrow("Installed app bundle identity changed");
    await removeTempDir(installed);
    await rename(installed + ".mid-read", installed);
    const parked = installed + ".fixture";
    await rename(installed, parked);
    await symlink(parked, installed);
    await expect(inspect()).rejects.toThrow("Untrusted installed app bundle directory");
    await expect(inspectClosed()).rejects.toThrow("Untrusted installed app bundle directory");
    await rm(installed);
    await mkdir(installed, { mode: 0o755 });
    await expect(inspect()).rejects.toThrow("authority does not match");
    await expect(inspectClosed()).rejects.toThrow("sealed direct predecessor");
    await removeTempDir(installed);
    await rename(parked, installed);
    const baseIdentity = {
      token: f.receipt.token,
      nextRevision: f.receipt.revision,
      nextVersion: f.receipt.instance.version,
      candidateDigest: approval.candidateDigest,
    };
    const priorInput = {
      ...f.input,
      requireCompletion: true,
      pendingApproval: {
        schemaVersion: 1,
        candidateDigest: approval.candidateDigest,
        capability: f.hold,
      },
    };
    await expect(
      withInstalledVersionRetirementFence(priorInput, async (authority) =>
        authority.readDirectMaintenancePredecessor(baseIdentity),
      ),
    ).rejects.toThrow("does not precede this finalized successor");
    const next = { ...f.current, version: "3.0.0", pid: 12, startedAt: "third" };
    const nextHold = {
      ...f.hold,
      token: "9".repeat(32),
      oldRevision: f.receipt.revision,
      nextRevision: "f".repeat(40),
      nextVersion: next.version,
      original: f.current,
    };
    const nextReceipt = {
      ...f.receipt,
      token: nextHold.token,
      revision: nextHold.nextRevision,
      instance: next,
    };
    const nextApproval = {
      schemaVersion: 1,
      candidateDigest: "8".repeat(64),
      capability: nextHold,
    };
    const registration = ({ uid: _uid, ...fields }: typeof next) => ({
      schemaVersion: 1,
      approved: true,
      ...fields,
    });
    await f.write("approval.json", nextApproval);
    await f.write("hold.json", nextHold);
    await f.write("stopped.json", { schemaVersion: 1, token: nextHold.token, original: f.current });
    await f.write("native-commit.json", {
      schemaVersion: 1,
      token: nextHold.token,
      revision: nextHold.nextRevision,
    });
    await f.write("receipt.json", nextReceipt);
    await f.write("registration-preimage.json", registration(f.current));
    await f.write("daemon.json", registration(next), f.root);
    await f.write(
      "approved-update.json",
      { ...approval, ...nextApproval, zipSha512: "6".repeat(128) },
      f.root,
    );
    const successorInput = {
      ...priorInput,
      runningRevision: nextReceipt.revision,
      runningVersion: next.version,
      pendingApproval: nextApproval,
      readLive: async () => next,
    };
    await finalizeCompletedInstalledUpdate(successorInput);
    await expect(
      withInstalledVersionRetirementFence(successorInput, async (authority) =>
        authority.readDirectMaintenancePredecessor(baseIdentity),
      ),
    ).resolves.toMatchObject({ planSha256, approval });
  });
});

test("released macOS maintenance owner does not block on a later process reusing its PID", () => {
  const owner = {
    pid: 62755,
    startedAt: "Tue Nov 24 04:09:59 2026",
    executable: "/private/Build Space/Candidate.app/Contents/MacOS/Neko Agent",
  };
  const live = (startedAt: string | null, commandLine: string | null, pid = owner.pid) =>
    ({ status: "alive", snapshot: { pid, startedAt, commandLine } }) as const;
  const later = "Sat Nov 28 02:48:50 2026";
  const osProcess = "/usr/libexec/replayd";
  expect(isReassignedReleasedMaintenancePid(owner, live(later, osProcess))).toBe(true);
  for (const observation of [
    live(owner.startedAt, osProcess),
    live("Mon Nov 23 05:43:00 2026", osProcess),
    live(later, owner.executable + " --paseo-installed-maintenance=apply"),
    live(later, "/replaced/Candidate.app/Contents/MacOS/Neko Agent"),
    live(later, "/replaced path/Candidate.app/Contents/MacOS/Neko Agent --flag"),
    live(later, "/replaced/Candidate.app/Contents/MacOS/Neko"),
    live(later, "/private/Build"),
    live(later, "replayd"),
    live(later, osProcess, owner.pid + 1),
    live(null, osProcess),
    live("unrecognized time", osProcess),
    { status: "error", error: new Error("process inspection unavailable") } as const,
  ]) {
    expect(isReassignedReleasedMaintenancePid(owner, observation)).toBe(false);
  }
});

test("startup releases only matching retirement fences after the owner actually exits", async () => {
  await fixture(async (f) => {
    await finalizeCompletedInstalledUpdate(f.input);
    const active = path.join(f.root, "daemon-update-v1");
    const provision = path.join(f.root, "provision.lock");
    const handoff = path.join(active, "handoff.lock");
    const approval = JSON.stringify({ fixture: "exact approval bytes" });
    await writeFile(path.join(f.root, "approved-update.json"), approval, { mode: 0o600 });
    const child = spawn("/bin/sleep", ["30"]);
    const done = once(child, "exit");
    const record = {
      purpose: "installed-archive-retirement-v1",
      nonce: "90000000-0000-4000-8000-000000000001",
      owner: { pid: child.pid, startedAt: "fixture owner", commandLine: "/bin/sleep 30" },
      token: f.receipt.token,
      approvalDigest: createHash("sha256").update(approval).digest("hex"),
    };
    try {
      await writeFile(provision, JSON.stringify({ ...record, role: "provision" }), { mode: 0o600 });
      await writeFile(handoff, JSON.stringify({ ...record, role: "handoff" }), { mode: 0o600 });
      await recoverInterruptedArchiveRetirement(f.home);
      await expect(lstat(provision)).resolves.toBeDefined();
      child.kill();
      await done;
      await writeFile(path.join(active, "approval.json"), "foreign handoff");
      await recoverInterruptedArchiveRetirement(f.home);
      await expect(lstat(provision)).resolves.toBeDefined();
      await rm(path.join(active, "approval.json"));
      await writeFile(handoff, JSON.stringify({ ...record, role: "provision" }));
      await recoverInterruptedArchiveRetirement(f.home);
      await expect(lstat(handoff)).resolves.toBeDefined();
      await writeFile(handoff, JSON.stringify({ ...record, role: "handoff" }));
      const lease = path.join(f.root, ".version-archive-exclusive-v1.lock");
      const rootIdentity = await lstat(f.root, { bigint: true });
      await writeFile(
        lease,
        JSON.stringify({
          schemaVersion: 1,
          nonce: "90000000-0000-4000-8000-000000000002",
          ownerPid: child.pid,
          deploymentIdentity: { dev: String(rootIdentity.dev), ino: String(rootIdentity.ino) },
          operation: {
            kind: "retire",
            currentToken: f.receipt.token,
            installedRevision: f.receipt.revision,
            approvalDigest: record.approvalDigest,
          },
        }),
        { mode: 0o600 },
      );
      await recoverInterruptedArchiveRetirement(f.home);
      await expect(lstat(lease)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(provision)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(handoff)).rejects.toMatchObject({ code: "ENOENT" });
      await mkdir(provision, { mode: 0o700 });
      await recoverInterruptedArchiveRetirement(f.home);
      await expect(lstat(provision)).resolves.toBeDefined();
    } finally {
      if (!child.killed) child.kill();
      await done;
    }
  });
});
