import { withInstalledVersionArchiveLease } from "../../../server/src/server/installed-version-archive-lease.js";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm, rename, rmdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  prepareInstalledReplacement,
  resumeInstalledReplacement,
} from "./installed-handoff-split.js";
import {
  UpdateAdmissionFence,
  createUpdateQuiescence,
} from "../../../server/src/server/update-quiescence.js";
import type { ApprovedHandoffHost } from "./installed-handoff-host.js";
import type { HandoffIdentity } from "./installed-daemon-handoff.js";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
async function fixture() {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-split-")));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const root = path.join(home, ".paseo-installed");
  await mkdir(root, { mode: 0o700 });
  const original: HandoffIdentity = {
    uid: process.getuid!(),
    home,
    serverId: "srv_fixture",
    pid: 100,
    startedAt: "old",
    listen: "127.0.0.1:12345",
    version: "1.0.0",
  };
  const { uid: _uid, ...fields } = original;
  await writeFile(
    path.join(root, "daemon.json"),
    JSON.stringify({ schemaVersion: 1, approved: true, ...fields }),
    { mode: 0o600 },
  );
  await writeFile(path.join(home, "user-data"), "preserved");
  let live: HandoffIdentity | null = original;
  let starts = 0;
  let stops = 0;
  const fence = new UpdateAdmissionFence();
  const quiescence = createUpdateQuiescence({
    identity: () => "fixture",
    fence,
    runtimes: () => [],
    missingIngressCoverage: () => [],
    blockers: () => [],
    stop: async () => {
      expect(fence.enter()).toBeNull();
      live = null;
      stops++;
    },
  });
  cleanups.push(async () => quiescence.dispose());
  let ticket: Awaited<ReturnType<typeof quiescence.prepare>>;
  const cap = {
    schemaVersion: 1 as const,
    token: "a".repeat(32),
    oldRevision: "b".repeat(40),
    nextRevision: "c".repeat(40),
    nextVersion: "1.1.0",
    original,
  };
  const host: ApprovedHandoffHost = {
    userHome: home,
    capability: cap,
    runningRevision: cap.oldRevision,
    verifyApproval: async () => {},
    verifyAdmission: async () => {
      ticket = await quiescence.prepare({
        mode: "daemon",
        daemonIdentity: "fixture",
        candidateDigest: "d".repeat(64),
      });
    },
    readExactInstance: async () => live,
    stopAfterDurablePrepare: async (_expected, persist) => {
      await quiescence.commitToShutdown(ticket, persist);
    },
    startApprovedRevision: async (revision) => {
      starts++;
      live = {
        ...original,
        pid: 101,
        startedAt: "new",
        version: revision === cap.nextRevision ? cap.nextVersion : original.version,
      };
      return live;
    },
  };
  return {
    home,
    root,
    host,
    fence,
    starts: () => starts,
    stops: () => stops,
    setLive: (value: HandoffIdentity | null) => {
      live = value;
    },
  };
}
it("persists stop across app exit, then resumes and CASes same home/server without re-stopping", async () => {
  const f = await fixture();
  await prepareInstalledReplacement(f.host);
  expect(f.starts()).toBe(0);
  expect(f.stops()).toBe(1);
  expect(f.fence.enter()).toBeNull();
  // New host object models a new signed app process; no in-memory ticket is reused.
  const next = {
    ...f.host,
    runningRevision: f.host.capability.nextRevision,
    verifyAdmission: async () => {
      throw Error("must not request old lease");
    },
  };
  const receipt = await resumeInstalledReplacement(next);
  expect(receipt.instance.home).toBe(f.home);
  expect(receipt.instance.serverId).toBe("srv_fixture");
  expect(f.starts()).toBe(1);
  expect(f.stops()).toBe(1);
  await resumeInstalledReplacement(next);
  expect(f.starts()).toBe(1);
  expect(JSON.parse(await readFile(path.join(f.root, "daemon.json"), "utf8")).pid).toBe(101);
  expect(await readFile(path.join(f.home, "user-data"), "utf8")).toBe("preserved");
});
it("verified original recovery build can resume stopped home without deleting data", async () => {
  const f = await fixture();
  await prepareInstalledReplacement(f.host);
  const receipt = await resumeInstalledReplacement({ ...f.host });
  expect(receipt.revision).toBe(f.host.capability.oldRevision);
  expect(receipt.instance.version).toBe("1.0.0");
});
it("unexpected concurrent daemon is not stopped or adopted", async () => {
  const f = await fixture();
  await prepareInstalledReplacement(f.host);
  f.setLive({ ...f.host.capability.original, pid: 999 });
  await expect(
    resumeInstalledReplacement({ ...f.host, runningRevision: f.host.capability.nextRevision }),
  ).rejects.toThrow("Unexpected live");
  expect(f.starts()).toBe(0);
  expect(f.stops()).toBe(1);
});
it("failed new startup retains lock and original registration rather than blind fallback", async () => {
  const f = await fixture();
  await prepareInstalledReplacement(f.host);
  const next = {
    ...f.host,
    runningRevision: f.host.capability.nextRevision,
    startApprovedRevision: async () => {
      throw Error("start failed");
    },
  };
  await expect(resumeInstalledReplacement(next)).rejects.toThrow("start failed");
  await expect(resumeInstalledReplacement(f.host)).rejects.toMatchObject({ code: "EEXIST" });
  expect(JSON.parse(await readFile(path.join(f.root, "daemon.json"), "utf8")).pid).toBe(100);
});
it("interrupted stop retains hold and lock and cannot silently start", async () => {
  const f = await fixture();
  f.host.stopAfterDurablePrepare = async (_expected, persist) => {
    await persist();
    throw Error("interrupted");
  };
  await expect(prepareInstalledReplacement(f.host)).rejects.toThrow("interrupted");
  await expect(
    resumeInstalledReplacement({ ...f.host, runningRevision: f.host.capability.nextRevision }),
  ).rejects.toMatchObject({ code: "EEXIST" });
  expect(f.starts()).toBe(0);
});

it("releases only its own pre-shutdown lock after an admission veto and permits a later attempt", async () => {
  const f = await fixture();
  const allow = f.host.verifyAdmission;
  f.host.verifyAdmission = async () => {
    throw Error("Runtime veto");
  };
  await expect(prepareInstalledReplacement(f.host)).rejects.toMatchObject({
    name: "PrecommitUpdateRejected",
  });
  expect(f.stops()).toBe(0);
  await expect(readFile(path.join(f.root, "daemon-update-v1", "hold.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  f.host.verifyAdmission = allow;
  await expect(prepareInstalledReplacement(f.host)).resolves.toEqual({
    state: "stopped-for-replacement",
  });
  expect(f.stops()).toBe(1);
});

// The maintenance transaction uses real private files and registration CAS. Bundle
// signatures and process ownership are explicit ports; these are not native E2E.
import { lstat, readdir, unlink } from "node:fs/promises";
import {
  inspectInstalledMaintenance,
  installedMaintenancePlanSchema,
  runInstalledMaintenance,
  maintenancePaths,
  maintenancePhases,
  maintenancePlanDigest,
  maintenanceRecord,
  type InstalledMaintenancePorts,
  type MaintenancePhase,
} from "./installed-maintenance.js";
import { refreshInstalledRegistration } from "./installed-registration-cas.js";

async function maintenanceFixture(
  precommit = false,
  actualReleaseVersions = false,
  finalized = false,
  versions?: { predecessor: string; candidate: string; legacyControl?: true },
  originalOffline = false,
) {
  const hasLegacyControl = () => versions?.legacyControl === true;
  const legacyControl = hasLegacyControl();
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-maintenance-")));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const token = "e".repeat(32),
    p = maintenancePaths(home, token);
  for (const dir of [p.transaction, p.installed, p.staged, p.candidate])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  const releaseVersion = (actual: string, fallback: string) =>
    actualReleaseVersions ? actual : fallback;
  const old = {
    uid: process.getuid!(),
    home,
    serverId: "srv_fixture",
    pid: 100,
    startedAt: "old",
    listen: "127.0.0.1:12345",
    version: releaseVersion("0.16.11", "1.0.0"),
  };
  const current = {
    ...old,
    pid: 200,
    startedAt: "current",
    version: versions?.predecessor ?? releaseVersion("0.16.12", "1.1.0"),
  };
  await writeFile(path.join(home, "server-id"), current.serverId, { mode: 0o600 });
  const prior = {
    schemaVersion: 1 as const,
    token: "a".repeat(32),
    oldRevision: "b".repeat(40),
    nextRevision: legacyControl ? "212754dfedb49d7b933aa7c63618a04fad96360d" : "c".repeat(40),
    nextVersion: current.version,
    original: old,
  };
  const cap = {
    ...prior,
    token,
    oldRevision: prior.nextRevision,
    nextRevision: "f".repeat(40),
    nextVersion: versions?.candidate ?? releaseVersion("0.16.15", "1.2.0"),
    original: current,
  };
  const offer = (c: typeof cap) => ({
    schemaVersion: 1 as const,
    approved: true as const,
    teamId: "3S673N48Y4",
    bundleId: "sh.paseo.local" as const,
    candidateDigest: "d".repeat(64),
    zipSha512: "d".repeat(128),
    capability: c,
  });
  const registration = ({ uid: _uid, ...fields }: HandoffIdentity) => ({
    schemaVersion: 1,
    approved: true,
    ...fields,
  });
  const put = (file: string, value: unknown) =>
    writeFile(file, JSON.stringify(value), { mode: 0o600 });
  for (const [name, value] of Object.entries({
    "hold.json": prior,
    "stopped.json": { schemaVersion: 1, token: prior.token, original: old },
    "native-commit.json": { schemaVersion: 1, token: prior.token, revision: prior.nextRevision },
    "receipt.json": {
      schemaVersion: 1,
      token: prior.token,
      revision: prior.nextRevision,
      instance: current,
    },
    "approval.json": { schemaVersion: 1, candidateDigest: "d".repeat(64), capability: prior },
    "registration-preimage.json": registration(old),
  }))
    await put(path.join(p.transaction, name), value);
  await put(path.join(p.root, "daemon.json"), registration(current));
  await put(path.join(p.root, "approved-update.json"), offer(prior));
  await writeFile(path.join(home, "user-data"), "history/auth/drafts preserved");
  const installed = {
    revision: prior.nextRevision,
    version: current.version,
    digest: "1".repeat(64),
    asarSha256: legacyControl
      ? "6de6511857d283abaed563321a5b1e20cd59451455ef959b69700a262836bebb"
      : "2".repeat(64),
  };
  const candidate = {
    revision: cap.nextRevision,
    version: cap.nextVersion,
    digest: "3".repeat(64),
    asarSha256: "4".repeat(64),
  };
  for (const [dir, value] of [
    [p.installed, installed],
    [p.staged, candidate],
    [p.candidate, candidate],
  ] as const)
    await put(path.join(dir, "bundle.json"), value);
  const verifyBundle = async (dir: string) =>
    JSON.parse(await readFile(path.join(dir, "bundle.json"), "utf8"));
  const pending = {
    ...cap,
    token: "9".repeat(32),
    nextRevision: "9".repeat(40),
    nextVersion: releaseVersion("0.16.14", "1.1.9"),
  };
  const generation = "11111111-1111-4111-8111-111111111111";
  const mailbox = path.join(p.root, "update-control", generation);
  const requestPath = path.join(mailbox, "requests", "22222222-2222-4222-8222-222222222222.json");
  const responsePath = path.join(mailbox, "responses", path.basename(requestPath));
  let readArchivedApplied: InstalledMaintenancePorts["readArchivedApplied"];
  if (precommit || finalized) {
    const directory = path.join(p.root, "completed-daemon-updates-v1", prior.token);
    await mkdir(path.dirname(directory), { mode: 0o700 });
    await rename(p.transaction, directory);
    await mkdir(p.transaction, { mode: 0o700 });
    if (!finalized) {
      await put(path.join(p.transaction, "approval.json"), {
        schemaVersion: 1,
        candidateDigest: offer(pending).candidateDigest,
        capability: pending,
      });
      await put(path.join(p.root, "approved-update.json"), offer(pending));
    }
    await put(path.join(directory, "finalization-v1.json"), { fixture: "verified archive" });
    readArchivedApplied = async () => ({
      directory,
      hold: prior,
      finalization: await maintenanceRecord(path.join(directory, "finalization-v1.json")),
      receipt: {
        schemaVersion: 1,
        token: prior.token,
        revision: prior.nextRevision,
        instance: current,
      },
      snapshots: new Map(
        await Promise.all(
          (await readdir(directory))
            .filter((name) => name !== "finalization-v1.json")
            .map(
              async (name) => [name, await maintenanceRecord(path.join(directory, name))] as const,
            ),
        ),
      ),
    });
    await mkdir(path.join(mailbox, "requests"), { recursive: true, mode: 0o700 });
    await mkdir(path.join(mailbox, "responses"), { mode: 0o700 });
    await put(path.join(p.root, "update-control", "descriptor.json"), {
      version: 1,
      generation,
      daemonIdentity: "exact-original",
      workerPid: legacyControl ? 101 : 201,
      serverId: current.serverId,
      instance: legacyControl
        ? { pid: old.pid, startedAt: old.startedAt, uid: old.uid }
        : { pid: current.pid, startedAt: current.startedAt, uid: current.uid },
      capabilities: { daemonCommit: true },
    });
  }
  const inspect = () =>
    inspectInstalledMaintenance(
      home,
      offer(cap),
      {
        verifyBundle,
        ...(legacyControl ? { legacyFinalizedControl: true as const } : {}),
        assertOriginal: async (actual) => {
          expect(actual).toEqual(current);
          return { workerPid: 201, ...(originalOffline ? { offline: true as const } : {}) };
        },
        readArchivedApplied,
      },
      precommit,
    );
  const preview = await inspect();
  await mkdir(p.control, { recursive: true, mode: 0o700 });
  let crash: MaintenancePhase | undefined,
    crashed = false,
    stops = 0,
    starts = 0,
    live: HandoffIdentity | null = originalOffline ? null : current;
  const receipt = {
    schemaVersion: 1 as const,
    token,
    revision: cap.nextRevision,
    instance: { ...current, pid: 300, startedAt: "next", version: cap.nextVersion },
  };
  const ports: InstalledMaintenancePorts = {
    readArchivedApplied,
    claim: async () => {},
    fence: async () => {},
    stop: async () => {
      if (live?.pid === current.pid) {
        live = null;
        stops++;
      }
      await mkdir(path.join(p.transaction, "handoff.lock"), { mode: 0o700 }).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
    },
    assertOffline: async () => expect(live).toBeNull(),
    verifyBundle,
    start: async () => {
      if (!live) {
        live = receipt.instance;
        starts++;
        await put(path.join(p.transaction, "receipt.json"), receipt);
      } else expect(live).toEqual(receipt.instance);
    },
    register: async () => {
      const actual = JSON.parse(await readFile(path.join(p.root, "daemon.json"), "utf8"));
      if (actual.pid === receipt.instance.pid)
        expect(actual).toEqual(registration(receipt.instance));
      else await refreshInstalledRegistration(home, cap, receipt);
    },
    ready: async () =>
      expect(JSON.parse(await readFile(path.join(p.root, "daemon.json"), "utf8"))).toEqual(
        registration(receipt.instance),
      ),
    finish: async () => {},
    assertPhase: async (phase) => {
      if (crash === phase && !crashed) {
        crashed = true;
        throw Error(`crash:${phase}`);
      }
    },
  };
  return {
    home,
    p,
    preview,
    inspect,
    pending,
    requestPath,
    responsePath,
    ports,
    setCrash: (phase: MaintenancePhase) => {
      crash = phase;
    },
    counts: () => ({ stops, starts }),
    put,
  };
}

it("startup failure after verified exchange keeps the new canonical app and exact forward candidate", async () => {
  const f = await maintenanceFixture();
  const plan = installedMaintenancePlanSchema.parse({
    ...f.preview.plan,
    appReplacement: "atomic-exchange-v1",
  });
  const digest = maintenancePlanDigest(plan);
  const swap = vi.fn(async () => {
    const temporary = f.p.staged + ".fixture";
    await rename(f.p.installed, temporary);
    await rename(f.p.staged, f.p.installed);
    await rename(temporary, f.p.staged);
  });
  const start = vi.fn(f.ports.start).mockRejectedValueOnce(Error("native start refused"));
  const ports = { ...f.ports, swapInstalledApps: swap, start };
  await expect(runInstalledMaintenance(f.home, plan, digest, "apply", ports)).rejects.toThrow(
    "native start refused",
  );
  expect(JSON.parse(await readFile(path.join(f.p.installed, "bundle.json"), "utf8"))).toEqual(
    plan.candidate,
  );
  expect(JSON.parse(await readFile(path.join(f.p.candidate, "bundle.json"), "utf8"))).toEqual(
    plan.candidate,
  );
  await expect(readFile(path.join(f.p.backup, "bundle.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(readFile(path.join(f.p.staged, "bundle.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(
    await readFile(path.join(f.p.control, "journal", "04-exchange-prepared.json"), "utf8"),
  ).toContain("exchange-prepared");
  await expect(
    runInstalledMaintenance(f.home, plan, digest, "recover", ports),
  ).resolves.toMatchObject({ state: "complete" });
  expect(swap).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledTimes(2);
});

for (const phase of maintenancePhases) {
  it(`recovers only the same plan after interrupted ${phase}, preserving history and exact signed backup`, async () => {
    const f = await maintenanceFixture();
    f.setCrash(phase);
    await expect(
      runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
    ).rejects.toThrow(`crash:${phase}`);
    const result = await runInstalledMaintenance(
      f.home,
      f.preview.plan,
      f.preview.digest,
      "recover",
      f.ports,
    );
    expect(result).toEqual({
      state: "complete",
      digest: f.preview.digest,
      revision: f.preview.plan.candidate.revision,
    });
    expect(f.counts()).toEqual({ stops: 1, starts: 1 });
    expect(await readFile(path.join(f.home, "user-data"), "utf8")).toBe(
      "history/auth/drafts preserved",
    );
    expect(JSON.parse(await readFile(path.join(f.p.backup, "bundle.json"), "utf8"))).toEqual(
      f.preview.plan.installed,
    );
    expect(JSON.parse(await readFile(path.join(f.p.installed, "bundle.json"), "utf8"))).toEqual(
      f.preview.plan.candidate,
    );
    for (const [name, bytes] of Object.entries(f.preview.plan.previous.files))
      expect(
        await readFile(
          path.join(f.p.root, "completed-daemon-updates-v1", f.preview.plan.previous.token, name),
          "utf8",
        ),
      ).toBe(bytes);
    expect(
      await runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "recover", f.ports),
    ).toEqual(result);
    expect(f.counts()).toEqual({ stops: 1, starts: 1 });
  });
}
it("rejects stale plan, unknown journal and changed bundle without deleting evidence", async () => {
  const f = await maintenanceFixture();
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, "0".repeat(64), "apply", f.ports),
  ).rejects.toThrow("preview changed");
  await f.put(path.join(f.p.staged, "bundle.json"), { changed: true });
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).rejects.toThrow("signed bundle changed");
  expect((await lstat(f.p.installed)).isDirectory()).toBe(true);
  expect(await readdir(path.join(f.p.root, "completed-daemon-updates-v1"))).toEqual([
    f.preview.plan.previous.token,
  ]);
  await unlink(path.join(f.p.staged, "bundle.json"));
  await f.put(path.join(f.p.control, "journal", "99-foreign.json"), {});
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "recover", f.ports),
  ).rejects.toThrow("Unknown maintenance journal");
});

import { InstalledMaintenanceOwner, type MaintenanceOwnerRuntime } from "./maintenance-owner.js";
import { maintenancePublish } from "./installed-maintenance.js";

async function physicalOwnerFixture(crashAt: string, initialPid = 10000) {
  const f = await maintenanceFixture();
  const executable = path.join(f.p.candidate, "Contents/MacOS/Neko Agent");
  await mkdir(path.dirname(executable), { recursive: true, mode: 0o700 });
  await writeFile(executable, "signed-executable-port", { mode: 0o700 });
  let pid = initialPid,
    injected = false;
  const checkpoint = async (name: string) => {
    if (name === crashAt && !injected) {
      injected = true;
      throw Error(`inside:${name}`);
    }
  };
  const runtime = (): MaintenanceOwnerRuntime => ({
    pid,
    executable,
    inspect: async (requested) =>
      requested === pid ? { pid, startedAt: `OS-${pid}`, executable } : null,
    checkpoint,
    renameAcquisition: async (_hash, _operation, from, to) => {
      await expect(lstat(to)).rejects.toMatchObject({ code: "ENOENT" });
      await rename(from, to);
    },
  });
  let owner: InstalledMaintenanceOwner;
  const ports: InstalledMaintenancePorts = {
    ...f.ports,
    checkpoint,
    claim: async (_plan, mode) => {
      owner = await InstalledMaintenanceOwner.claim(
        f.home,
        f.preview.plan,
        f.preview.digest,
        mode,
        runtime(),
      );
    },
    fence: async () => {
      await owner.fence();
    },
    assertOffline: async (plan) => {
      await owner.assert();
      await f.ports.assertOffline(plan);
    },
    register: async () => {
      const receipt = JSON.parse(
        (await maintenanceRecord(path.join(f.p.transaction, "receipt.json"))).bytes,
      );
      const { uid: _uid, ...fields } = receipt.instance;
      const actual = JSON.parse(
        (await maintenanceRecord(path.join(f.p.root, "daemon.json"))).bytes,
      );
      if (
        JSON.stringify(actual) === JSON.stringify({ schemaVersion: 1, approved: true, ...fields })
      )
        return;
      await owner.withRegistrationCas((scope) =>
        refreshInstalledRegistration(f.home, f.preview.plan.approval.capability, receipt, scope),
      );
    },
    ready: async (plan) => {
      await f.ports.ready(plan);
      const receipt = JSON.parse(
        (await maintenanceRecord(path.join(f.p.transaction, "receipt.json"))).bytes,
      );
      await maintenancePublish(
        path.join(f.p.control, "ready.json"),
        JSON.stringify({
          schemaVersion: 1,
          digest: f.preview.digest,
          receipt,
          candidate: f.preview.plan.candidate,
        }),
      );
    },
    finish: async () => {
      await owner.finish();
    },
  };
  return {
    ...f,
    ports,
    restartOwner: () => {
      pid++;
    },
  };
}
for (const fault of [
  "acquisition-intent",
  "acquisition-owner-renamed",
  "acquisition-provision-renamed",
  "acquisition-handoff-renamed",
  "owner-claimed",
  "activation-intent",
  "activation-created",
  "activation-recorded",
  "handoff-archived",
  "handoff-new-directory",
  "handoff-transferred",
  "registration-renamed",
  "release-intent",
  "release-handoff",
  "release-provision",
  "release-activation",
]) {
  it(`recovers a physical filesystem interruption inside ${fault} without reclaiming foreign records`, async () => {
    const f = await physicalOwnerFixture(fault);
    await expect(
      runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
    ).rejects.toThrow(`inside:${fault}`);
    const acquisition = JSON.parse(
      (await maintenanceRecord(path.join(f.p.control, "acquisition-intent.json"))).bytes,
    );
    const before = await readFile(
      path.join(
        f.p.control,
        fault === "acquisition-intent"
          ? `.acquire-${acquisition.nonce}/owner/owner.json`
          : "owner.lock/owner.json",
      ),
      "utf8",
    );
    const ownership = JSON.parse(before);
    f.restartOwner();
    await expect(
      runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "recover", f.ports),
    ).resolves.toEqual({
      state: "complete",
      digest: f.preview.digest,
      revision: f.preview.plan.candidate.revision,
    });
    const after = JSON.parse(
      await readFile(path.join(f.p.control, "owner.lock/owner.json"), "utf8"),
    );
    expect(after.provision).toEqual(ownership.provision);
    expect(after.handoff).toEqual(ownership.handoff);
    expect(await readdir(path.join(f.p.control, "journal"))).toHaveLength(12);
    await expect(lstat(path.join(f.p.root, "provision.lock"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(lstat(path.join(f.home, ".home-activation-lease-v1"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readFile(path.join(f.home, "user-data"), "utf8")).toBe(
      "history/auth/drafts preserved",
    );
  });
}
it("rejects activation inode replacement after its ownership was durably recorded", async () => {
  const f = await physicalOwnerFixture("activation-recorded");
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).rejects.toThrow("inside:activation-recorded");
  const marker = path.join(f.home, ".home-activation-lease-v1");
  const bytes = await readFile(marker, "utf8");
  const swapped = `${marker}.foreign`;
  await writeFile(swapped, bytes, { mode: 0o600 });
  await rename(swapped, marker);
  f.restartOwner();
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "recover", f.ports),
  ).rejects.toThrow("activation inode");
  expect(await readFile(marker, "utf8")).toBe(bytes);
});

import { beginMaintenanceGeneration, openMaintenanceGeneration } from "./maintenance-generation.js";
import {
  withOwnedInstalledProvisionFence,
  refreshInstalledRegistrationGeneration,
} from "./installed-registration-cas.js";
import { createHash, randomUUID, generateKeyPairSync, sign } from "node:crypto";

it("starts a new authenticated generation only after proven absence and preserves previous receipt/registration evidence", async () => {
  const f = await maintenanceFixture();
  f.setCrash("registered");
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).rejects.toThrow("crash:registered");
  const previous = JSON.parse(
    (await maintenanceRecord(path.join(f.p.transaction, "receipt.json"))).bytes,
  );
  await f.put(path.join(f.p.control, "acquired-instance.json"), previous.instance);
  const next = {
    ...previous,
    instance: { ...previous.instance, pid: 400, startedAt: "recovered-generation" },
  };
  const denied = randomUUID();
  await expect(
    beginMaintenanceGeneration(f.home, f.preview.plan, denied, async () => {
      throw Error("Foreign live process");
    }),
  ).rejects.toThrow("Foreign live process");
  await expect(lstat(path.join(f.p.control, "generations", denied))).rejects.toMatchObject({
    code: "ENOENT",
  });
  let injected = false;
  const generation = await beginMaintenanceGeneration(
    f.home,
    f.preview.plan,
    randomUUID(),
    async () => {},
    async (point) => {
      if (point === "generation-acquired-recorded" && !injected) {
        injected = true;
        throw Error("Acquisition pointer interrupted");
      }
    },
  );
  await expect(
    generation.replace("acquired", JSON.stringify(next.instance), async () => {}),
  ).rejects.toThrow("pointer interrupted");
  expect(
    JSON.parse((await maintenanceRecord(path.join(f.p.control, "acquired-instance.json"))).bytes),
  ).toEqual(previous.instance);
  const resumed = await openMaintenanceGeneration(f.home, f.preview.plan, generation.id);
  expect(await resumed.captured()).toEqual(next.instance);
  await resumed.replace("acquired", JSON.stringify(next.instance), async () => {});
  await resumed.replace("receipt", JSON.stringify(next), async () => {});
  await mkdir(path.join(f.p.root, "provision.lock"), { mode: 0o700 });
  const scopeIdentity = await lstat(path.join(f.p.root, "provision.lock"));
  await withOwnedInstalledProvisionFence(
    f.home,
    scopeIdentity,
    async () => {},
    async (scope) => {
      await refreshInstalledRegistrationGeneration(
        f.home,
        f.preview.plan.approval.capability,
        next,
        generation.id,
        scope,
      );
    },
  );
  expect(JSON.parse((await maintenanceRecord(path.join(f.p.root, "daemon.json"))).bytes).pid).toBe(
    400,
  );
  expect(JSON.parse(resumed.intent.before.receipt!.bytes)).toEqual(previous);
  expect(
    JSON.parse(
      (
        await maintenanceRecord(
          path.join(f.p.control, "generations", generation.id, "registration-preimage.json"),
        )
      ).bytes,
    ).pid,
  ).toBe(300);
  expect(
    JSON.parse(
      (await maintenanceRecord(path.join(f.p.transaction, "registration-preimage.json"))).bytes,
    ).pid,
  ).toBe(200);
  expect((await lstat(path.join(f.p.root, "provision.lock"))).ino).toBe(scopeIdentity.ino);
});

it("retains a dead acquired-only generation without fabricating a receipt or adopting a foreign process", async () => {
  const f = await maintenanceFixture();
  f.setCrash("published");
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).rejects.toThrow("crash:published");
  const acquired = {
    ...f.preview.plan.approval.capability.original,
    pid: 300,
    startedAt: "dead-acquired",
  };
  await f.put(path.join(f.p.control, "acquired-instance.json"), acquired);
  const generation = await beginMaintenanceGeneration(
    f.home,
    f.preview.plan,
    randomUUID(),
    async () => {},
  );
  expect(generation.intent.before.receipt).toBeNull();
  expect(JSON.parse(generation.intent.before.acquired!.bytes)).toEqual(acquired);
  const next = { ...acquired, pid: 400, startedAt: "new-acquired" };
  await generation.replace("acquired", JSON.stringify(next), async () => {});
  await expect(lstat(path.join(f.p.transaction, "receipt.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(
    generation.replace("receipt", "{}", async () => {
      throw Error("Unknown owner");
    }),
  ).rejects.toThrow("Unknown owner");
  expect(
    JSON.parse((await maintenanceRecord(path.join(f.p.control, "acquired-instance.json"))).bytes),
  ).toEqual(next);
});

it("never releases a physical barrier before the verified-completion journal exists", async () => {
  const f = await physicalOwnerFixture("activation-recorded");
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).rejects.toThrow("inside:activation-recorded");
  await f.put(path.join(f.p.control, "ready.json"), {
    digest: f.preview.digest,
    receipt: {
      token: f.preview.plan.approval.capability.token,
      revision: f.preview.plan.candidate.revision,
    },
  });
  await expect(f.ports.finish(f.preview.plan)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await lstat(path.join(f.p.root, "provision.lock"))).isDirectory()).toBe(true);
  expect((await lstat(path.join(f.home, ".home-activation-lease-v1"))).isFile()).toBe(true);
});

it("rejects a foreign handoff inode created during the archived-directory crash window", async () => {
  const f = await physicalOwnerFixture("handoff-archived");
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).rejects.toThrow("inside:handoff-archived");
  await mkdir(path.join(f.p.transaction, "handoff.lock"), { recursive: true, mode: 0o700 });
  const foreign = await lstat(path.join(f.p.transaction, "handoff.lock"));
  f.restartOwner();
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "recover", f.ports),
  ).rejects.toThrow("Foreign maintenance handoff inode");
  expect((await lstat(path.join(f.p.transaction, "handoff.lock"))).ino).toBe(foreign.ino);
  expect(
    await readFile(
      path.join(
        f.p.root,
        "completed-daemon-updates-v1",
        f.preview.plan.previous.token,
        "receipt.json",
      ),
      "utf8",
    ),
  ).toBe(f.preview.plan.previous.files["receipt.json"]);
});

it("rejects forged and expired provision scopes without changing registration or reclaiming its lock", async () => {
  const f = await maintenanceFixture();
  f.setCrash("registered");
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).rejects.toThrow("crash:registered");
  const receipt = JSON.parse(
    (await maintenanceRecord(path.join(f.p.transaction, "receipt.json"))).bytes,
  );
  await mkdir(path.join(f.p.root, "provision.lock"), { mode: 0o700 });
  const lock = await lstat(path.join(f.p.root, "provision.lock"));
  const before = await maintenanceRecord(path.join(f.p.root, "daemon.json"));
  const expired = await withOwnedInstalledProvisionFence(
    f.home,
    lock,
    async () => {},
    async (scope) => scope,
  );
  for (const scope of [expired, { kind: "installed-maintenance-provision-fence" as const }])
    await expect(
      refreshInstalledRegistration(f.home, f.preview.plan.approval.capability, receipt, scope),
    ).rejects.toThrow("Unissued provision fence");
  expect(await maintenanceRecord(path.join(f.p.root, "daemon.json"))).toEqual(before);
  expect((await lstat(path.join(f.p.root, "provision.lock"))).ino).toBe(lock.ino);
});

it("a recover request cannot create a fresh owner or barriers", async () => {
  const f = await physicalOwnerFixture("none");
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "recover", f.ports),
  ).rejects.toThrow("No recoverable maintenance owner");
  await expect(lstat(path.join(f.p.root, "provision.lock"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(lstat(path.join(f.p.control, "owner.lock"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect((await readdir(f.p.transaction)).sort()).toEqual(
    Object.keys(f.preview.plan.previous.files).sort(),
  );
});

it("recovers repeated receipt publication crashes using the exact registered generation snapshot", async () => {
  const f = await maintenanceFixture();
  f.setCrash("registered");
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).rejects.toThrow("crash:registered");
  const initial = JSON.parse(
    (await maintenanceRecord(path.join(f.p.transaction, "receipt.json"))).bytes,
  );
  await mkdir(path.join(f.p.root, "provision.lock"), { mode: 0o700 });
  const fence = await lstat(path.join(f.p.root, "provision.lock"));
  for (const pid of [400, 500, 600, 700]) {
    const generation = await beginMaintenanceGeneration(
      f.home,
      f.preview.plan,
      randomUUID(),
      async () => {},
    );
    const next = {
      ...initial,
      instance: { ...initial.instance, pid, startedAt: `generation-${pid}` },
    };
    await generation.replace("receipt", JSON.stringify(next), async () => {});
    if (pid === 400 || pid === 600) continue; // Receipt durable, registration never attempted; that daemon then dies.
    const before = await maintenanceRecord(path.join(f.p.root, "daemon.json"));
    expect(generation.intent.registration).toEqual(before);
    await withOwnedInstalledProvisionFence(
      f.home,
      fence,
      async () => {},
      (scope) =>
        refreshInstalledRegistrationGeneration(
          f.home,
          f.preview.plan.approval.capability,
          next,
          generation.id,
          scope,
        ),
    );
    expect(
      JSON.parse((await maintenanceRecord(path.join(f.p.root, "daemon.json"))).bytes).pid,
    ).toBe(pid);
    expect(
      (
        await maintenanceRecord(
          path.join(f.p.control, "generations", generation.id, "registration-preimage.json"),
        )
      ).bytes,
    ).toBe(before.bytes);
  }
});

import { MaintenanceLiveChallenge } from "./maintenance-live-challenge.js";
import { maintenanceProcessOwner } from "./maintenance-owner.js";
import {
  verifyLiveMaintenanceChallenge,
  authenticateInstalledMaintenanceGrant,
} from "../../../server/src/server/installed-maintenance-continuation.js";
it.skipIf(process.platform !== "darwin")(
  "requires a live process-issued challenge, rejects forged grants/replay/stale owner/source/phase/fence changes",
  async () => {
    const executor = await maintenanceProcessOwner(process.pid);
    expect(executor).not.toBeNull();
    let held = true;
    const issuer = new MaintenanceLiveChallenge(async () => {
      if (!held) throw Error("Fence changed");
      return "starting";
    });
    cleanups.push(() => issuer.close());
    const challenge = await issuer.listen();
    const persistedPair = generateKeyPairSync("ed25519");
    const payload = {
      schemaVersion: 1 as const,
      purpose: "installed-maintenance" as const,
      planDigest: "a".repeat(64),
      nonce: "b".repeat(64),
      home: "/fixture/home",
      serverId: "srv_fixture",
      sourceRevision: "c".repeat(40),
      teamId: "3S673N48Y4",
      candidateToken: "d".repeat(32),
      candidateAsarSha256: "e".repeat(64),
      owner: executor!,
      publicKey: persistedPair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      scope: "start-installed-daemon" as const,
      executor: executor!,
      generation: randomUUID(),
      challenge,
    };
    const encode = (value: typeof payload, key: typeof persistedPair.privateKey) =>
      Buffer.from(
        JSON.stringify({
          payload: value,
          signature: sign(null, Buffer.from(JSON.stringify(value)), key).toString("base64"),
        }),
      ).toString("base64");
    const encoded = encode(payload, persistedPair.privateKey);
    issuer.issue(encoded, payload);
    const {
      scope: _scope,
      executor: _executor,
      generation: _generation,
      challenge: _challenge,
      ...marker
    } = payload;
    const { grant } = authenticateInstalledMaintenanceGrant(marker, encoded);
    await expect(
      verifyLiveMaintenanceChallenge(encoded, grant, "starting"),
    ).resolves.toBeUndefined();
    const forgedPair = generateKeyPairSync("ed25519"),
      forgedMarker = {
        ...marker,
        publicKey: forgedPair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      },
      forgedPayload = { ...payload, publicKey: forgedMarker.publicKey };
    const forgedEncoded = encode(forgedPayload, forgedPair.privateKey);
    const forged = authenticateInstalledMaintenanceGrant(forgedMarker, forgedEncoded);
    // Genuine live listener + matching forged key/marker/grant files are insufficient.
    await expect(
      verifyLiveMaintenanceChallenge(forgedEncoded, forged.grant, "starting"),
    ).rejects.toThrow("did not issue");
    await expect(
      verifyLiveMaintenanceChallenge(encoded + "forged", grant, "starting"),
    ).rejects.toThrow("did not issue");
    await expect(
      verifyLiveMaintenanceChallenge(
        encoded,
        { ...grant, payload: { ...payload, sourceRevision: "f".repeat(40) } },
        "starting",
      ),
    ).rejects.toThrow("binding changed");
    await expect(verifyLiveMaintenanceChallenge(encoded, grant, "registered")).rejects.toThrow(
      "binding changed",
    );
    await expect(
      verifyLiveMaintenanceChallenge(
        encoded,
        {
          ...grant,
          payload: { ...payload, executor: { ...payload.executor, startedAt: "reused PID" } },
        },
        "starting",
      ),
    ).rejects.toThrow("absent or reused");
    const nonce = "1".repeat(64);
    const send = () =>
      fetch(`http://127.0.0.1:${challenge.port}/installed-maintenance/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grant: encoded, nonce }),
      });
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(403);
    held = false;
    await expect(verifyLiveMaintenanceChallenge(encoded, grant, "starting")).rejects.toThrow(
      "did not issue",
    );
    await issuer.close();
    await expect(verifyLiveMaintenanceChallenge(encoded, grant, "starting")).rejects.toThrow();
  },
);

it("binds first-generation registration to the intent inode and retains the standard next-update preimage", async () => {
  const f = await maintenanceFixture();
  f.setCrash("published");
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).rejects.toThrow("crash:published");
  const generation = await beginMaintenanceGeneration(
    f.home,
    f.preview.plan,
    randomUUID(),
    async () => {},
  );
  const capability = f.preview.plan.approval.capability;
  const next = {
    schemaVersion: 1 as const,
    token: capability.token,
    revision: capability.nextRevision,
    instance: {
      ...capability.original,
      pid: 300,
      startedAt: "first-generation",
      version: capability.nextVersion,
    },
  };
  await generation.replace("receipt", JSON.stringify(next), async () => {});
  await mkdir(path.join(f.p.root, "provision.lock"), { mode: 0o700 });
  const fence = await lstat(path.join(f.p.root, "provision.lock"));
  const registration = path.join(f.p.root, "daemon.json"),
    preserved = path.join(f.p.root, "preserved-registration.json");
  await rename(registration, preserved);
  await writeFile(registration, generation.intent.registration.bytes, { mode: 0o600 });
  const cas = () =>
    withOwnedInstalledProvisionFence(
      f.home,
      fence,
      async () => {},
      (scope) =>
        refreshInstalledRegistrationGeneration(f.home, capability, next, generation.id, scope),
    );
  await expect(cas()).rejects.toThrow("snapshot changed");
  await unlink(registration);
  await rename(preserved, registration);
  await expect(cas()).resolves.toBeUndefined();
  expect(
    (await maintenanceRecord(path.join(f.p.transaction, "registration-preimage.json"))).bytes,
  ).toBe(generation.intent.registration.bytes);
  expect(JSON.parse((await maintenanceRecord(registration)).bytes).pid).toBe(300);
});

it("runs a second token transaction with recovery/replay while exact legacy completion remains untouched", async () => {
  const f = await physicalOwnerFixture("never", 2147483640);
  await f.put(path.join(f.p.control, "approved-plan.json"), f.preview.plan);
  await runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports);
  const legacy = path.join(f.p.root, "maintenance-v1");
  // Model the already-completed older binary layout, before attempting the next transaction.
  await rename(f.p.control, legacy);
  const snapshot = async () => {
    const value: Record<string, unknown> = {};
    for (const name of ["", ...(await readdir(legacy, { recursive: true })).sort()]) {
      const file = path.join(legacy, name),
        st = await lstat(file);
      value[name] = {
        dev: st.dev,
        ino: st.ino,
        mode: st.mode,
        bytes: st.isFile() ? await readFile(file, "utf8") : null,
      };
    }
    return value;
  };
  const before = await snapshot(),
    current = JSON.parse(await readFile(path.join(f.p.transaction, "receipt.json"), "utf8"));
  const c = {
    ...f.preview.plan.approval.capability,
    token: "1".repeat(32),
    oldRevision: current.revision,
    nextRevision: "2".repeat(40),
    nextVersion: "1.3.0",
    original: current.instance,
  };
  const next = maintenancePaths(f.home, c.token),
    candidate = { ...f.preview.plan.candidate, revision: c.nextRevision, version: c.nextVersion };
  for (const dir of [next.staged, next.candidate]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await f.put(path.join(dir, "bundle.json"), candidate);
  }
  const verifyBundle = async (dir: string) =>
    JSON.parse(await readFile(path.join(dir, "bundle.json"), "utf8"));
  const preview = await inspectInstalledMaintenance(
    f.home,
    { ...f.preview.plan.approval, capability: c },
    {
      verifyBundle,
      assertOriginal: async (original) => {
        expect(original).toEqual(current.instance);
        return { workerPid: 301 };
      },
    },
  );
  expect(await snapshot()).toEqual(before);
  await mkdir(next.control, { mode: 0o700 });
  const receipt = {
    schemaVersion: 1 as const,
    token: c.token,
    revision: c.nextRevision,
    instance: { ...current.instance, pid: 400, startedAt: "second", version: c.nextVersion },
  };
  let offline = false,
    crashed = false;
  const ports: InstalledMaintenancePorts = {
    claim: async () => {},
    fence: async () => {},
    stop: async () => {
      offline = true;
      await mkdir(path.join(next.transaction, "handoff.lock"), { mode: 0o700 });
    },
    assertOffline: async () => {
      expect(offline).toBe(true);
    },
    verifyBundle,
    start: async () => {
      await f.put(path.join(next.transaction, "receipt.json"), receipt);
    },
    register: async () => {
      await refreshInstalledRegistration(f.home, c, receipt);
    },
    ready: async () => {},
    finish: async () => {
      await rm(path.join(next.transaction, "handoff.lock"), { recursive: true });
    },
    assertPhase: async (phase) => {
      if (phase === "archived" && !crashed) {
        crashed = true;
        throw Error("second transaction crash");
      }
    },
  };
  await expect(
    runInstalledMaintenance(f.home, preview.plan, preview.digest, "apply", ports),
  ).rejects.toThrow("second transaction crash");
  const done = await runInstalledMaintenance(
    f.home,
    preview.plan,
    preview.digest,
    "recover",
    ports,
  );
  expect(done.state).toBe("complete");
  expect(
    await runInstalledMaintenance(f.home, preview.plan, preview.digest, "recover", ports),
  ).toEqual(done);
  expect(await snapshot()).toEqual(before);
});

for (const checkpoint of [
  "precommit-abandoned-archived",
  "precommit-approval.json-published",
  "precommit-hold.json-published",
  "precommit-stopped.json-published",
  "precommit-native-commit.json-published",
]) {
  it(`recovers an inspected precommit supersession after ${checkpoint}, with full prior archive unchanged`, async () => {
    const f = await maintenanceFixture(true);
    const archived = await f.ports.readArchivedApplied!(f.home);
    const originalDirectory = await lstat(f.p.transaction);
    f.ports.checkpoint = async (name) => {
      if (name === checkpoint) throw Error(`crash:${name}`);
    };
    await expect(
      runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports, true),
    ).rejects.toThrow(`crash:${checkpoint}`);
    f.ports.checkpoint = undefined;
    await expect(
      runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "recover", f.ports, true),
    ).resolves.toMatchObject({ state: "complete" });
    expect(f.counts()).toEqual({ stops: 1, starts: 1 });
    expect((await lstat(f.p.transaction)).ino).toBe(originalDirectory.ino);
    expect(await f.ports.readArchivedApplied!(f.home)).toEqual(archived);
    const auditPath = path.join(f.p.root, "abandoned-daemon-updates-v1", `${f.pending.token}.json`);
    const audit = JSON.parse(await readFile(auditPath, "utf8"));
    expect(audit).toMatchObject({
      digest: f.preview.digest,
      offer: f.preview.plan.previousOffer,
      stagedApproval: f.preview.plan.precommit!.previousApproval,
      archivedAppliedToken: f.preview.plan.previous.token,
      successorToken: f.preview.plan.approval.capability.token,
    });
    expect((await lstat(auditPath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path.join(f.p.root, "approved-update.json"), "utf8"))).toEqual(
      f.preview.plan.approval,
    );
  });
}

it.each([
  "hold.json",
  "stopped.json",
  "native-commit.json",
  "receipt.json",
  "handoff.lock",
  "unknown",
])("rejects .14's %s instead of treating it as strictly precommit", async (name) => {
  const f = await maintenanceFixture(true);
  // Keep the destination absent; inspection must reject the active evidence first.
  await f.put(path.join(f.p.transaction, name), {});
  await expect(f.inspect()).rejects.toThrow("not strictly precommit");
  expect(f.counts()).toEqual({ starts: 0, stops: 0 });
});

it("rejects an exact precommit plan submitted through the legacy completed maintenance mode", async () => {
  const f = await maintenanceFixture(true);
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).rejects.toThrow("mode does not authorize");
  expect(f.counts()).toEqual({ starts: 0, stops: 0 });
});

it.each(["pending request", "unexpired ticket", "daemon commit", "foreign registration"])(
  "does not modify the offer when %s appears after preview",
  async (kind) => {
    const f = await maintenanceFixture(true);
    const id = path.basename(f.requestPath, ".json");
    if (kind === "foreign registration") {
      await f.put(path.join(f.p.root, "daemon.json"), { changed: true });
    } else {
      const commit = kind === "daemon commit";
      await f.put(f.requestPath, {
        version: 1,
        id,
        operation: commit ? "commit" : "prepare",
        ...(commit ? { ticket: { mode: "daemon" } } : {}),
      });
      if (kind !== "pending request")
        await f.put(f.responsePath, {
          version: 1,
          id,
          ok: true,
          result: { expiresAt: Date.now() + 60_000, daemonIdentity: "exact-original" },
        });
    }
    await expect(
      runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports, true),
    ).rejects.toThrow();
    expect(f.counts()).toEqual({ starts: 0, stops: 0 });
    expect((await maintenanceRecord(path.join(f.p.root, "approved-update.json"))).bytes).toBe(
      f.preview.plan.previousOffer.bytes,
    );
  },
);

it("withholds all promotion if a mailbox request arrives while acquiring the offline fence", async () => {
  const f = await maintenanceFixture(true);
  const stop = f.ports.stop;
  f.ports.stop = async (...args) => {
    await stop(...args);
    const id = path.basename(f.requestPath, ".json");
    await f.put(f.requestPath, { version: 1, id, operation: "prepare" });
  };
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports, true),
  ).rejects.toThrow("unresolved");
  expect((await readdir(f.p.transaction)).sort()).toEqual(["approval.json", "handoff.lock"]);
  expect(f.counts()).toEqual({ starts: 0, stops: 1 });
  expect((await maintenanceRecord(path.join(f.p.root, "approved-update.json"))).bytes).toBe(
    f.preview.plan.previousOffer.bytes,
  );
});

it("accepts an old answered prepare after expiry rather than blocking on historical mailbox files", async () => {
  const f = await maintenanceFixture(true);
  const id = path.basename(f.requestPath, ".json");
  await f.put(f.requestPath, { version: 1, id, operation: "prepare" });
  await f.put(f.responsePath, {
    version: 1,
    id,
    ok: true,
    result: { expiresAt: 1, daemonIdentity: "exact-original" },
  });
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports, true),
  ).resolves.toMatchObject({ state: "complete" });
});

it("does not trust a completed archived journal if its successor changed before replacing the bundle", async () => {
  const f = await maintenanceFixture(true);
  f.ports.assertPhase = async (phase) => {
    if (phase === "archived") {
      await f.put(path.join(f.p.transaction, "hold.json"), { wrong: true });
    }
  };
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports, true),
  ).rejects.toThrow("successor evidence changed");
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "recover", f.ports, true),
  ).rejects.toThrow("successor evidence changed");
  expect(f.counts()).toEqual({ starts: 0, stops: 1 });
  expect((await maintenanceRecord(path.join(f.p.root, "approved-update.json"))).bytes).toBe(
    f.preview.plan.previousOffer.bytes,
  );
});

import {
  inspectInstalledOfflineRollback,
  offlineRollbackDigest,
  offlineRollbackPaths,
  readInterruptedOwnerTakeover,
  readUnacquiredRollbackGenerations,
  runInstalledOfflineRollback,
  type InstalledOfflineRollbackPorts,
} from "./installed-offline-rollback.js";
import { finalized32StrandedRecovery } from "./stranded-recovery-scope.js";

it.each([
  "unchanged",
  "foreign history",
  "changed acquisition",
  "changed activation",
  "changed key",
] as const)(
  "proves the exact acquisition owner survived a finalized retry (%s)",
  async (scenario) => {
    const f = await maintenanceFixture(false, false, true);
    const digest = f.preview.digest;
    const control = f.p.control;
    const nonce = "c".repeat(64);
    const lock = path.join(control, "owner.lock");
    const history = path.join(lock, "owners");
    const stage = path.join(control, `.acquire-${nonce}`);
    const activationPath = path.join(f.home, ".home-activation-lease-v1");
    const hashed = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
    const identity = async (file: string) => {
      const { dev, ino } = await lstat(file);
      return { dev, ino };
    };
    const pair = generateKeyPairSync("ed25519");
    const privatePem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const first = { pid: 404, startedAt: "initial", executable: "/fixture/Paseo" };
    const retry = { ...first, pid: 405, startedAt: "retry" };
    const marker = {
      schemaVersion: 1,
      purpose: "installed-maintenance",
      planDigest: digest,
      nonce,
      home: f.home,
      serverId: "fixture",
      sourceRevision: f.preview.plan.candidate.revision,
      teamId: f.preview.plan.approval.teamId,
      candidateToken: f.preview.plan.approval.capability.token,
      candidateAsarSha256: f.preview.plan.candidate.asarSha256,
      owner: first,
      publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
    for (const dir of [lock, history, stage]) await mkdir(dir, { mode: 0o700 });
    await f.put(activationPath, marker);
    const activation = await maintenanceRecord(activationPath);
    const provision = { dev: 1, ino: 2 };
    const handoff = { dev: 1, ino: 3 };
    const acquired = { marker, executor: first, provision, handoff };
    const initial = { ...acquired, activation: await identity(activationPath) };
    const archivedName = `${hashed(JSON.stringify(initial))}.json`;
    await f.put(path.join(history, archivedName), initial);
    await f.put(path.join(lock, "owner.json"), { ...initial, executor: retry });
    const key = path.join(lock, "key.pem");
    await writeFile(key, privatePem, { mode: 0o600 });
    const acquisitionPath = path.join(control, "acquisition-intent.json");
    await f.put(acquisitionPath, {
      schemaVersion: 1,
      digest,
      nonce,
      executor: first,
      stage: await identity(stage),
      locks: { owner: await identity(lock), provision, handoff },
      ownerHash: hashed(JSON.stringify(acquired)),
      keyHash: hashed(privatePem),
    });
    await f.put(path.join(control, "acquisition-complete.json"), {
      schemaVersion: 1,
      digest,
      intentHash: hashed((await maintenanceRecord(acquisitionPath)).bytes),
    });
    const activationIntentPath = path.join(control, "activation-intent.json");
    await f.put(activationIntentPath, { schemaVersion: 1, digest, bytes: activation.bytes });
    if (scenario === "foreign history") await f.put(path.join(history, "foreign.json"), {});
    if (scenario === "changed acquisition")
      await f.put(path.join(control, "acquisition-complete.json"), {});
    if (scenario === "changed activation") await f.put(activationIntentPath, {});
    if (scenario === "changed key") await writeFile(key, "foreign");
    const observed = readInterruptedOwnerTakeover(control, digest, {
      owner: await maintenanceRecord(path.join(lock, "owner.json")),
      activation,
      provision,
      handoff,
    });
    if (scenario !== "unchanged") {
      await expect(observed).rejects.toThrow();
      return;
    }
    expect((await observed).original).toEqual(
      await maintenanceRecord(path.join(history, archivedName)),
    );
  },
);

it.each(["unchanged", "prior-acquired", "unexpected-generation", "changed-intent"] as const)(
  "verifies both reviewed unacquired .32 generations and no others (%s)",
  async (scenario) => {
    const f = await maintenanceFixture(false, false, true);
    const { plan } = f.preview;
    const { currentGeneration, priorGeneration, interruptedDigest } = finalized32StrandedRecovery;
    const directories = path.join(f.p.control, "generations");
    const contents = {
      schemaVersion: 1,
      digest: interruptedDigest,
      capability: plan.approval.capability,
      before: { acquired: null, receipt: null, ready: null },
      registration: plan.registration,
    };
    for (const id of [currentGeneration, priorGeneration]) {
      const directory = path.join(directories, id);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await f.put(path.join(directory, "intent.json"), contents);
    }
    if (scenario === "prior-acquired")
      await f.put(path.join(directories, priorGeneration, "acquired.json"), {});
    if (scenario === "unexpected-generation")
      await mkdir(path.join(directories, "aa").toString(), { mode: 0o700 });
    if (scenario === "changed-intent")
      await f.put(path.join(directories, priorGeneration, "intent.json"), {
        ...contents,
        digest: "a".repeat(64),
      });
    const observed = readUnacquiredRollbackGenerations(
      f.p.control,
      currentGeneration,
      [priorGeneration],
      plan,
      interruptedDigest,
    );
    if (scenario !== "unchanged") {
      await expect(observed).rejects.toThrow();
      return;
    }
    const evidence = await observed;
    expect(evidence.priorGenerationIntents[priorGeneration]!.bytes).toBe(
      evidence.generationIntent.bytes,
    );
    expect(evidence.priorGenerationIntents[priorGeneration]!.ino).not.toBe(
      evidence.generationIntent.ino,
    );
    expect(Object.keys(evidence.generationDirectories).sort()).toEqual(
      [currentGeneration, priorGeneration].sort(),
    );
  },
);

async function strandedFixture() {
  const f = await maintenanceFixture(true, true);
  const { plan, digest } = f.preview;
  const token = plan.approval.capability.token;
  const generation = "12345678-1111-4111-8111-111111111111";
  const activation = path.join(f.home, ".home-activation-lease-v1");
  const proof = {
    schemaVersion: 1,
    purpose: "installed-maintenance",
    planDigest: digest,
    home: f.home,
    candidateToken: token,
    serverId: plan.approval.capability.original.serverId,
    teamId: plan.approval.teamId,
    sourceRevision: plan.candidate.revision,
    candidateAsarSha256: plan.candidate.asarSha256,
    nonce: "3".repeat(64),
    publicKey: "fixture-public-key",
  };
  const executor = {
    pid: 404,
    startedAt: "old executor",
    executable: path.join(f.p.candidate, "Contents/MacOS/Neko Agent"),
  };
  const marker = { ...proof, owner: executor };
  await f.put(path.join(f.p.control, "approved-plan.json"), plan);
  f.ports.start = async () => {
    const generationPath = path.join(f.p.control, "generations", generation);
    for (const dir of [
      generationPath,
      path.join(f.p.root, "provision.lock"),
      path.join(f.p.control, "owner.lock"),
    ])
      await mkdir(dir, { recursive: true, mode: 0o700 });
    await f.put(activation, marker);
    const fileIdentity = async (filename: string) => {
      const { dev, ino } = await lstat(filename);
      return { dev, ino };
    };
    await f.put(path.join(f.p.control, "owner.lock", "owner.json"), {
      marker,
      executor,
      activation: await fileIdentity(activation),
      provision: await fileIdentity(path.join(f.p.root, "provision.lock")),
      handoff: await fileIdentity(path.join(f.p.transaction, "handoff.lock")),
    });
    await f.put(path.join(generationPath, "intent.json"), {
      schemaVersion: 1,
      digest,
      capability: plan.approval.capability,
      before: { acquired: null, receipt: null, ready: null },
      registration: plan.registration,
    });
    await f.put(path.join(f.p.control, "phase.json"), {
      schemaVersion: 1,
      planDigest: digest,
      phase: "starting",
      generation,
    });
    throw Error("Maintenance owner invocation changed");
  };
  await expect(
    runInstalledMaintenance(f.home, plan, digest, "apply", f.ports, true),
  ).rejects.toThrow("Maintenance owner invocation changed");
  const paths = offlineRollbackPaths(f.home, token);
  const ownBundle = paths.recoveryCandidate;
  await mkdir(ownBundle, { recursive: true, mode: 0o700 });
  await f.put(path.join(ownBundle, "bundle.json"), { ...plan.candidate, revision: "7".repeat(40) });
  const ports: InstalledOfflineRollbackPorts = {
    verifyBundle: f.ports.verifyBundle,
    readArchivedApplied: f.ports.readArchivedApplied,
    assertOffline: vi.fn(async (_plan, pid) => {
      expect(pid).toBe(executor.pid);
    }),
    assertClaim: vi.fn(async () => {}),
  };
  const inspect = () => inspectInstalledOfflineRollback(f.home, token, digest, ownBundle, ports);
  return { ...f, activation, paths, ownBundle, ports, inspect, token };
}

it.each([
  "quarantined-failed-app",
  "archived-failed-handoff",
  "restored-prior-offer",
  "archived-old-control",
] as const)(
  "resumes a stranded-only offline rewind at %s without ever releasing activation",
  async (at) => {
    const f = await strandedFixture();
    const plan = await f.inspect();
    const digest = offlineRollbackDigest(plan);
    f.ports.checkpoint = async (step) => {
      expect(await maintenanceRecord(f.activation)).toEqual(plan.activation);
      if (step === at) throw Error("interrupted rewind");
    };
    await expect(
      runInstalledOfflineRollback(f.home, plan, digest, f.ownBundle, f.ports),
    ).rejects.toThrow("interrupted rewind");
    f.ports.checkpoint = undefined;
    await expect(
      runInstalledOfflineRollback(f.home, plan, digest, f.ownBundle, f.ports),
    ).resolves.toEqual({
      state: "rewound-offline-activation-still-held",
      revision: plan.interrupted.installed.revision,
    });
    expect(await maintenanceRecord(f.activation)).toEqual(plan.activation);
    expect(await maintenanceRecord(path.join(f.p.root, "daemon.json"))).toEqual(
      plan.interrupted.registration,
    );
    expect(await f.ports.verifyBundle(f.p.installed, "")).toEqual(plan.interrupted.installed);
    expect(await f.ports.verifyBundle(f.paths.failedApp, "")).toEqual(plan.interrupted.candidate);
    expect((await readdir(f.p.transaction)).sort()).toEqual(["approval.json"]);
    expect((await maintenanceRecord(path.join(f.p.root, "approved-update.json"))).bytes).toBe(
      plan.interrupted.previousOffer.bytes,
    );
    expect(await f.ports.readArchivedApplied!(f.home)).toBeDefined();
    expect(f.counts()).toEqual({ starts: 0, stops: 1 });
  },
  20_000,
);

it.each([
  "started phase",
  "real process or unconfirmed socket",
  "candidate receipt",
  "foreign old activation",
])(
  "refuses a stranded rewind when %s appears",
  async (kind) => {
    const f = await strandedFixture();
    if (kind === "real process or unconfirmed socket")
      f.ports.assertOffline = async () => {
        throw Error("Unconfirmed listener");
      };
    if (kind === "started phase")
      await f.put(path.join(f.p.control, "journal", "07-started.json"), {});
    if (kind === "candidate receipt") await f.put(path.join(f.p.transaction, "receipt.json"), {});
    if (kind === "foreign old activation") await f.put(f.activation, {});
    await expect(f.inspect()).rejects.toThrow();
    await expect(lstat(f.paths.failedApp)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await f.ports.verifyBundle(f.p.installed, "")).toEqual(f.preview.plan.candidate);
  },
  20_000,
);

async function correctedOwnerFixture(finalized = false) {
  const f = await maintenanceFixture(
    !finalized,
    true,
    finalized,
    finalized
      ? {
          predecessor: finalized32StrandedRecovery.predecessorVersion,
          candidate: finalized32StrandedRecovery.correctedVersion,
        }
      : undefined,
  );
  const scope = {
    interruptedToken: finalized ? finalized32StrandedRecovery.interruptedToken : "2".repeat(32),
    interruptedDigest: finalized ? finalized32StrandedRecovery.interruptedDigest : "2".repeat(64),
    reviewedRecovery: "3".repeat(64),
  };
  const plan = installedMaintenancePlanSchema.parse({ ...f.preview.plan, stranded: scope });
  const digest = maintenancePlanDigest(plan);
  const executable = path.join(f.p.candidate, "Contents/MacOS/Neko Agent");
  await mkdir(path.dirname(executable), { recursive: true, mode: 0o700 });
  await writeFile(executable, "signed-owner-fixture", { mode: 0o700 });
  await f.put(path.join(f.p.control, "approved-plan.json"), plan);
  const archive = path.join(
    f.p.root,
    finalized ? "finalized-maintenance-successors-v1" : "abandoned-daemon-updates-v1",
  );
  await mkdir(archive, { mode: 0o700 });
  const firstAudit = path.join(
    archive,
    finalized ? `${plan.previous.token}-${scope.interruptedToken}.json` : `${f.pending.token}.json`,
  );
  await f.put(firstAudit, {
    schemaVersion: 1,
    reason: finalized ? "successor-of-finalized-install" : "superseded-before-commit",
    digest: scope.interruptedDigest,
    successorToken: scope.interruptedToken,
    offer: plan.previousOffer,
    stagedApproval: plan.precommit!.previousApproval,
    archivedAppliedToken: plan.previous.token,
  });
  const firstAuditSnapshot = await maintenanceRecord(firstAudit);
  const rollback = path.join(f.p.root, "offline-rollbacks-v1", scope.interruptedToken);
  await mkdir(rollback, { recursive: true, mode: 0o700 });
  const activation = path.join(f.home, ".home-activation-lease-v1");
  await f.put(activation, {
    schemaVersion: 1,
    purpose: "installed-maintenance",
    home: f.home,
    serverId: plan.approval.capability.original.serverId,
    sourceRevision: "4".repeat(40),
    teamId: plan.approval.teamId,
    candidateToken: scope.interruptedToken,
    candidateAsarSha256: "8".repeat(64),
    planDigest: scope.interruptedDigest,
    nonce: "5".repeat(64),
    publicKey: "fixture-old-public-key",
    owner: { pid: 408, executable: "/old-signed-owner", startedAt: "old-owner" },
  });
  const previousActivation = await maintenanceRecord(activation);
  let pid = 409;
  const checkpoint = vi.fn(async (_step: string) => {});
  const runtime = (): MaintenanceOwnerRuntime => ({
    pid,
    executable,
    checkpoint,
    inspect: async (requested) =>
      requested === pid ? { pid, startedAt: `start-${pid}`, executable } : null,
    renameAcquisition: async (_digest, _name, from, to) => {
      await expect(lstat(to)).rejects.toMatchObject({ code: "ENOENT" });
      await rename(from, to);
    },
  });
  const auth = { scope, previousActivation, assertPrepared: vi.fn(async () => {}) };
  return {
    ...f,
    plan,
    digest,
    scope,
    auth,
    activation,
    runtime,
    checkpoint,
    firstAudit,
    firstAuditSnapshot,
    setNewOwner: () => {
      pid += 1;
    },
  };
}

it.each(["before-atomic-swap", "after-atomic-swap"] as const)(
  "reconciles the authenticated corrected owner after %s, with no ordinary alias or activation gap",
  async (point) => {
    const f = await correctedOwnerFixture();
    await expect(
      InstalledMaintenanceOwner.claim(f.home, f.plan, f.digest, "apply", f.runtime()),
    ).rejects.toThrow("lacks exact stranded");
    f.checkpoint.mockImplementation(async (step) => {
      if (step === point) throw Error("stranded crash");
    });
    const owner = await InstalledMaintenanceOwner.claim(
      f.home,
      f.plan,
      f.digest,
      "apply",
      f.runtime(),
      f.auth,
    );
    await expect(owner.fence()).rejects.toThrow("stranded crash");
    const during = JSON.parse((await maintenanceRecord(f.activation)).bytes);
    expect(during.planDigest).toBe(
      point === "before-atomic-swap" ? f.scope.interruptedDigest : f.digest,
    );
    f.setNewOwner();
    f.checkpoint.mockReset().mockResolvedValue(undefined);
    const recovered = await InstalledMaintenanceOwner.claim(
      f.home,
      f.plan,
      f.digest,
      "recover",
      f.runtime(),
      f.auth,
    );
    await recovered.fence();
    await recovered.assert();
    const actual = await maintenanceRecord(f.activation);
    expect(JSON.parse(actual.bytes)).toMatchObject({
      planDigest: f.digest,
      candidateToken: f.plan.approval.capability.token,
    });
    expect(await maintenanceRecord(f.firstAudit)).toEqual(f.firstAuditSnapshot);
  },
  20_000,
);

it("preserves the first abandonment evidence while a corrected plan uses a separately named second audit", async () => {
  const f = await correctedOwnerFixture();
  // This fixture isolates audit/transaction behavior. The authentic held owner is tested above.
  await unlink(f.activation);
  await expect(
    runInstalledMaintenance(f.home, f.plan, f.digest, "apply", f.ports, true),
  ).rejects.toThrow("lacks exact stranded");
  await expect(
    runInstalledMaintenance(f.home, f.plan, f.digest, "apply", f.ports, true, f.scope),
  ).resolves.toMatchObject({ state: "complete" });
  expect(await maintenanceRecord(f.firstAudit)).toEqual(f.firstAuditSnapshot);
  const second = f.firstAudit.replace(".json", `-${f.plan.approval.capability.token}.json`);
  expect(JSON.parse((await maintenanceRecord(second)).bytes)).toMatchObject({
    stranded: f.scope,
    successorToken: f.plan.approval.capability.token,
  });
});

it("a corrected .33 stranded plan accepts only the exact finalized .32 approval and preserves its audit", async () => {
  const f = await correctedOwnerFixture(true);
  // The transaction/audit test isolates the native claim; the native transfer
  // behavior is exercised by the separate interrupted owner tests.
  await unlink(f.activation);
  const foreignScope = { ...f.scope, interruptedDigest: "a".repeat(64) };
  const foreignPlan = { ...f.plan, stranded: foreignScope };
  await expect(
    runInstalledMaintenance(
      f.home,
      foreignPlan,
      maintenancePlanDigest(foreignPlan),
      "apply",
      f.ports,
      false,
      foreignScope,
    ),
  ).rejects.toThrow("distinct reviewed corrected plan");
  await expect(
    runInstalledMaintenance(f.home, f.plan, f.digest, "apply", f.ports, true, f.scope),
  ).rejects.toThrow("mode does not authorize");
  expect(await readdir(f.p.transaction)).toEqual([]);
  const first = JSON.parse(f.firstAuditSnapshot.bytes);
  await f.put(f.firstAudit, { ...first, stagedApproval: first.offer });
  await expect(
    runInstalledMaintenance(f.home, f.plan, f.digest, "apply", f.ports, false, f.scope),
  ).rejects.toThrow();
  await f.put(f.firstAudit, first);
  await expect(
    runInstalledMaintenance(f.home, f.plan, f.digest, "apply", f.ports, false, f.scope),
  ).resolves.toMatchObject({ state: "complete" });
  expect(await maintenanceRecord(f.firstAudit)).toEqual(f.firstAuditSnapshot);
  const second = path.join(
    path.dirname(f.firstAudit),
    `${f.plan.previous.token}-${f.plan.approval.capability.token}.json`,
  );
  expect(JSON.parse((await maintenanceRecord(second)).bytes)).toMatchObject({
    reason: "successor-of-finalized-install",
    stranded: f.scope,
    stagedApproval: null,
  });
});

it("prepares the corrected signed plan from a held offline rewind without synthesizing a fresh .12 registration", async () => {
  const f = await strandedFixture();
  const rewind = await f.inspect();
  const rewindDigest = offlineRollbackDigest(rewind);
  await runInstalledOfflineRollback(f.home, rewind, rewindDigest, f.ownBundle, f.ports);
  const versioned = await f.ports.verifyBundle(f.ownBundle, "");
  const token = "6".repeat(32);
  const corrected = {
    ...rewind.interrupted.approval,
    candidateDigest: "7".repeat(64),
    zipSha512: "8".repeat(128),
    capability: {
      ...rewind.interrupted.approval.capability,
      token,
      nextRevision: versioned.revision,
    },
  };
  const scope = {
    interruptedToken: rewind.token,
    interruptedDigest: rewind.interruptedDigest,
    reviewedRecovery: "9".repeat(64),
  };
  const next = maintenancePaths(f.home, token);
  await mkdir(next.candidate, { recursive: true, mode: 0o700 });
  await f.put(path.join(next.candidate, "bundle.json"), versioned);
  const preview = await inspectInstalledMaintenance(
    f.home,
    corrected,
    {
      verifyBundle: f.ports.verifyBundle,
      readArchivedApplied: f.ports.readArchivedApplied,
      assertOriginal: async (identity) => {
        expect(identity).toEqual(rewind.interrupted.approval.capability.original);
        expect(await maintenanceRecord(f.activation)).toEqual(rewind.activation);
        expect(await maintenanceRecord(path.join(f.p.root, "daemon.json"))).toEqual(
          rewind.interrupted.registration,
        );
        return { workerPid: rewind.interrupted.originalWorkerPid };
      },
    },
    true,
    { scope, previousActivation: rewind.activation },
  );
  expect(preview.plan).toMatchObject({
    candidate: versioned,
    registration: rewind.interrupted.registration,
    previous: rewind.interrupted.previous,
    stranded: scope,
  });
  expect(preview.plan.precommit?.previousApproval?.bytes).toBe(
    rewind.interrupted.precommit?.previousApproval?.bytes,
  );
  await expect(
    inspectInstalledMaintenance(
      f.home,
      corrected,
      {
        verifyBundle: f.ports.verifyBundle,
        readArchivedApplied: f.ports.readArchivedApplied,
        assertOriginal: async () => ({ workerPid: rewind.interrupted.originalWorkerPid }),
      },
      true,
    ),
  ).rejects.toThrow();
  expect(await maintenanceRecord(f.activation)).toEqual(rewind.activation);
  expect(f.counts()).toEqual({ starts: 0, stops: 1 });
}, 25_000);

it("takes official handoff before the archive lease; a busy archive never stops the daemon", async () => {
  const f = await fixture();
  const lock = path.join(f.root, "daemon-update-v1", "handoff.lock");
  const held = await fsIdentity(f.root);
  const operation = { kind: "read", token: f.host.capability.token } as const;
  const leaseArgs = {
    deploymentRoot: f.root,
    deploymentIdentity: held,
    operation,
    assertCurrent: () => true,
  };
  await withInstalledVersionArchiveLease(leaseArgs, async () => {
    await expect(
      prepareInstalledReplacement(f.host, async (stop) => {
        expect((await lstat(lock)).isDirectory()).toBe(true);
        await withInstalledVersionArchiveLease(leaseArgs, stop);
      }),
    ).rejects.toThrow("lease is busy");
    expect(f.stops()).toBe(0);
    await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  });
  await prepareInstalledReplacement(f.host, async (stop) => {
    await withInstalledVersionArchiveLease(leaseArgs, stop);
  });
  expect(f.stops()).toBe(1);
});

async function fsIdentity(name: string) {
  const { dev, ino } = await lstat(name, { bigint: true });
  return { dev: String(dev), ino: String(ino) };
}

it("finalized direct maintenance inspects the exact archived applied install without restoring old transaction files", async () => {
  const f = await maintenanceFixture(false, false, true);
  const archived = await f.ports.readArchivedApplied!(f.home);
  expect(f.preview.plan.precommit?.finalized).toBe(true);
  expect(f.preview.plan.precommit?.previousApproval).toBeNull();
  expect(await readdir(f.p.transaction)).toEqual([]);
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).resolves.toMatchObject({ state: "complete" });
  expect(await f.ports.readArchivedApplied!(f.home)).toEqual(archived);
  const audit = JSON.parse(
    await readFile(
      path.join(
        f.p.root,
        "finalized-maintenance-successors-v1",
        `${f.preview.plan.previous.token}-${f.preview.plan.approval.capability.token}.json`,
      ),
      "utf8",
    ),
  );
  expect(audit.reason).toBe("successor-of-finalized-install");
  expect(f.counts()).toEqual({ stops: 1, starts: 1 });
});
it("updates an offline finalized installation without stopping or starting the old daemon", async () => {
  const f = await maintenanceFixture(false, false, true, undefined, true);
  expect(f.preview.plan.originalOffline).toBe(true);
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).resolves.toMatchObject({ state: "complete" });
  expect(f.counts()).toEqual({ stops: 0, starts: 1 });
  expect(await readFile(path.join(f.home, "user-data"), "utf8")).toBe(
    "history/auth/drafts preserved",
  );
  const registered = JSON.parse(await readFile(path.join(f.p.root, "daemon.json"), "utf8"));
  expect(registered).toMatchObject({ pid: 300, version: f.preview.plan.candidate.version });
});

it("rejects an offline upgrade unless the predecessor is finalized and the transaction is empty", async () => {
  for (const precommit of [false, true]) {
    await expect(maintenanceFixture(precommit, false, false, undefined, true)).rejects.toThrow(
      "Offline upgrade requires an empty transaction and a finalized predecessor",
    );
  }
});

it("binds finalized live maintenance to the replacement server after a registered cold start", async () => {
  const f = await maintenanceFixture(false, false, true);
  const archived = await f.ports.readArchivedApplied!(f.home);
  const old = f.preview.plan.approval.capability.original;
  const original = { ...old, pid: 271, startedAt: "new-server-generation" };
  const { uid, ...fields } = original;
  await f.put(path.join(f.p.root, "daemon.json"), { schemaVersion: 1, approved: true, ...fields });
  await f.put(path.join(f.p.root, "update-control", "descriptor.json"), {
    version: 1,
    generation: "11111111-1111-4111-8111-111111111111",
    daemonIdentity: "exact-restarted",
    workerPid: 272,
    serverId: original.serverId,
    instance: { pid: original.pid, startedAt: original.startedAt, uid },
    capabilities: { daemonCommit: true },
  });
  await rmdir(f.p.control);
  // Use a distinct unclaimed token for a second inspection.
  const token = "7".repeat(32);
  const candidate = maintenancePaths(f.home, token).candidate;
  await mkdir(candidate, { recursive: true, mode: 0o700 });
  await f.put(path.join(candidate, "bundle.json"), f.preview.plan.candidate);
  const next = {
    ...f.preview.plan.approval,
    capability: { ...f.preview.plan.approval.capability, original, token },
  };
  const ports = {
    ...f.ports,
    assertOriginal: async (actual: HandoffIdentity) => {
      expect(actual).toEqual(original);
      return { workerPid: 272 };
    },
  };
  const result = await inspectInstalledMaintenance(f.home, next, ports);
  expect(result.plan.precommit?.finalized).toBe(true);
  expect(result.plan.approval.capability.original).toEqual(original);
  expect(await f.ports.readArchivedApplied!(f.home)).toEqual(archived);
  await expect(
    inspectInstalledMaintenance(f.home, next, {
      ...ports,
      assertOriginal: async () => ({ workerPid: 272, offline: true as const }),
    }),
  ).rejects.toThrow();
});
it.each(["approval.json", "unknown", "hold.json"])(
  "finalized direct maintenance rejects newly present %s before claiming",
  async (name) => {
    const f = await maintenanceFixture(false, false, true);
    await f.put(path.join(f.p.transaction, name), {});
    await expect(
      runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
    ).rejects.toThrow();
    expect(f.counts()).toEqual({ stops: 0, starts: 0 });
  },
);
it("finalized direct maintenance cannot be submitted as abandoned-offer precommit authority", async () => {
  const f = await maintenanceFixture(false, false, true);
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports, true),
  ).rejects.toThrow("mode does not authorize");
});
for (const checkpoint of [
  "precommit-abandoned-archived",
  "precommit-approval.json-published",
  "precommit-hold.json-published",
  "precommit-stopped.json-published",
  "precommit-native-commit.json-published",
]) {
  it(`finalized direct maintenance recovers exact prefix after ${checkpoint}`, async () => {
    const f = await maintenanceFixture(false, false, true);
    const archived = await f.ports.readArchivedApplied!(f.home);
    f.ports.checkpoint = async (name) => {
      if (name === checkpoint) throw Error("fixture interrupted");
    };
    await expect(
      runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
    ).rejects.toThrow("fixture interrupted");
    f.ports.checkpoint = undefined;
    await expect(
      runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "recover", f.ports),
    ).resolves.toMatchObject({ state: "complete" });
    expect(await f.ports.readArchivedApplied!(f.home)).toEqual(archived);
    expect(f.counts()).toEqual({ stops: 1, starts: 1 });
  });
}

it.each(["archive", "offer", "registration"])(
  "finalized direct maintenance rejects changed %s evidence before side effects",
  async (kind) => {
    const f = await maintenanceFixture(false, false, true);
    if (kind === "archive") {
      const archive = await f.ports.readArchivedApplied!(f.home);
      await f.put(path.join(archive.directory, "finalization-v1.json"), { changed: true });
    }
    if (kind === "offer")
      await f.put(path.join(f.p.root, "approved-update.json"), f.preview.plan.approval);
    if (kind === "registration") await f.put(path.join(f.p.root, "daemon.json"), { changed: true });
    await expect(
      runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
    ).rejects.toThrow();
    expect(f.counts()).toEqual({ stops: 0, starts: 0 });
  },
);

it("requires the exact retired empty mailbox for the signed legacy release and preserves user state on migration", async () => {
  const f = await maintenanceFixture(false, false, true, {
    predecessor: "0.19.1",
    candidate: "0.19.3",
    legacyControl: true,
  });
  expect(f.preview.plan.precommit).toMatchObject({ finalized: true, legacyFinalizedControl: true });
  expect(f.preview.plan.originalWorkerPid).toBe(201);
  const oldDescriptor = JSON.parse(f.preview.plan.precommit!.control.bytes);
  expect(oldDescriptor.workerPid).toBe(101);
  await f.put(f.requestPath, {});
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).rejects.toThrow();
  expect(f.counts()).toEqual({ stops: 0, starts: 0 });
  await rm(f.requestPath);
  await expect(
    runInstalledMaintenance(f.home, f.preview.plan, f.preview.digest, "apply", f.ports),
  ).resolves.toMatchObject({ state: "complete" });
  expect(await readFile(path.join(f.home, "user-data"), "utf8")).toBe(
    "history/auth/drafts preserved",
  );
});

it("rejects legacy recovery for an unrelated signed revision", async () => {
  const f = await maintenanceFixture(false, false, true);
  const token = "7".repeat(32);
  const candidate = maintenancePaths(f.home, token).candidate;
  await mkdir(candidate, { recursive: true, mode: 0o700 });
  await f.put(path.join(candidate, "bundle.json"), f.preview.plan.candidate);
  await expect(
    inspectInstalledMaintenance(
      f.home,
      {
        ...f.preview.plan.approval,
        capability: { ...f.preview.plan.approval.capability, token },
      },
      {
        ...f.ports,
        legacyFinalizedControl: true,
        assertOriginal: async () => ({ workerPid: 201 }),
      },
    ),
  ).rejects.toThrow("Legacy finalized control");
  expect(f.counts()).toEqual({ stops: 0, starts: 0 });
});
