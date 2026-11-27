import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, writeFile, readFile, rm, realpath, rename, lstat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  installedMaintenancePlanSchema,
  maintenancePaths,
  maintenancePhases,
  maintenancePlanDigest,
} from "./installed-maintenance.js";
import {
  retireReleasedDirectRepairCandidate,
  retireReleasedMaintenanceBackup,
} from "./installed-backup-retirement.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const hex = (char: string, size: number) => char.repeat(size);
const reference = {
  token: hex("a", 32),
  candidateDigest: hex("4", 64),
  nextRevision: hex("2", 40),
  nextVersion: "0.16.40",
};
const oldApp = {
  revision: hex("1", 40),
  version: "0.16.40",
  digest: hex("5", 64),
  asarSha256: hex("6", 64),
};
const has = async (file: string) => Boolean(await lstat(file).catch(() => null));

async function fixture(phaseCount = maintenancePhases.length) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-backup-retirement-")));
  dirs.push(home);
  const p = maintenancePaths(home, reference.token);
  const parent = path.dirname(p.installed);
  const quarantine = path.join(parent, `.Paseo-retiring-previous-${reference.token}`);
  const oldMarker = path.join(p.backup, "old-app");
  const currentMarker = path.join(p.installed, "active-app");
  await mkdir(path.join(p.control, "journal"), { recursive: true, mode: 0o700 });
  await mkdir(p.backup, { recursive: true });
  await mkdir(p.installed, { recursive: true });
  await writeFile(oldMarker, "previous");
  await writeFile(currentMarker, "live");
  const snapshot = { bytes: "{}", dev: 1, ino: 1 };
  const plan = installedMaintenancePlanSchema.parse({
    schemaVersion: 1,
    purpose: "installed-maintenance",
    previous: { token: hex("b", 32), files: {} },
    registration: snapshot,
    previousOffer: snapshot,
    originalWorkerPid: 101,
    installed: oldApp,
    candidate: { ...oldApp, revision: reference.nextRevision, version: reference.nextVersion },
    approval: {
      schemaVersion: 1,
      approved: true,
      teamId: "AAAAAAAAAA",
      bundleId: "sh.paseo.local",
      candidateDigest: reference.candidateDigest,
      zipSha512: hex("7", 128),
      capability: {
        schemaVersion: 1,
        token: reference.token,
        oldRevision: oldApp.revision,
        nextRevision: reference.nextRevision,
        nextVersion: reference.nextVersion,
        original: {
          uid: process.getuid!(),
          home,
          serverId: "fixture",
          pid: 92,
          startedAt: "fixture",
          listen: "unix:/fixture",
          version: oldApp.version,
        },
      },
    },
  });
  const digest = maintenancePlanDigest(plan);
  await writeFile(path.join(p.control, "approved-plan.json"), JSON.stringify(plan), {
    mode: 0o600,
  });
  for (const [index, phase] of maintenancePhases.slice(0, phaseCount).entries()) {
    await writeFile(
      path.join(p.control, "journal", `${String(index).padStart(2, "0")}-${phase}.json`),
      JSON.stringify({ schemaVersion: 1, digest, phase }),
      { mode: 0o600 },
    );
  }
  const assertCurrent = vi.fn(async () => {});
  const ports = {
    verifyBundle: vi.fn(async () => oldApp),
    inUse: vi.fn(async () => false),
    removeBundle: vi.fn((file: string) => rm(file, { recursive: true })),
  };
  return {
    home,
    p,
    quarantine,
    oldMarker,
    currentMarker,
    assertCurrent,
    ports,
    run: () => retireReleasedMaintenanceBackup(home, reference, assertCurrent, ports),
  };
}

describe("released installed app retirement", () => {
  it("reclaims only the signed finalized previous copy, including an equal semantic version", async () => {
    const f = await fixture();
    const foreign = path.join(path.dirname(f.p.backup), ".Paseo-previous-unknown.app");
    await mkdir(foreign);
    await expect(f.run()).resolves.toBe("retired");
    expect(await has(f.p.backup)).toBe(false);
    expect(await has(f.currentMarker)).toBe(true);
    expect(await has(foreign)).toBe(true);
    expect(f.ports.removeBundle).toHaveBeenCalledExactlyOnceWith(
      path.join(f.quarantine, "bundle.app"),
    );
    await expect(f.run()).resolves.toBe("absent");
    expect(f.ports.removeBundle).toHaveBeenCalledTimes(1);
  });

  it("preserves backup for aborted or not fully released maintenance", async () => {
    const f = await fixture(maintenancePhases.length - 1);
    await expect(f.run()).resolves.toBe("unverified");
    expect(await has(f.oldMarker)).toBe(true);
    expect(f.ports.verifyBundle).not.toHaveBeenCalled();
  });

  it("preserves an in-use previous copy or rejected signature", async () => {
    const f = await fixture();
    f.ports.inUse.mockResolvedValueOnce(true);
    await expect(f.run()).resolves.toBe("in-use");
    f.ports.verifyBundle.mockResolvedValueOnce({ ...oldApp, digest: hex("8", 64) });
    await expect(f.run()).rejects.toThrow(/does not match/);
    expect(await has(f.oldMarker)).toBe(true);
    expect(f.ports.removeBundle).not.toHaveBeenCalled();
  });

  it("resumes only the exact claimed inode after interrupted partial deletion", async () => {
    const f = await fixture();
    f.ports.removeBundle.mockImplementationOnce(async (file) => {
      await rm(path.join(file, "old-app"));
      throw Error("interrupted");
    });
    await expect(f.run()).rejects.toThrow("interrupted");
    expect(await has(f.p.backup)).toBe(false);
    expect(await has(path.join(f.quarantine, "bundle.app"))).toBe(true);
    f.ports.verifyBundle.mockRejectedValue(Error("partial payload no longer signable"));
    await expect(f.run()).resolves.toBe("retired");
    expect(await has(f.currentMarker)).toBe(true);
  });

  it("never removes a substituted path after quarantine", async () => {
    const f = await fixture();
    f.ports.removeBundle.mockRejectedValueOnce(Error("interrupted"));
    await expect(f.run()).rejects.toThrow("interrupted");
    const claimed = path.join(f.quarantine, "bundle.app");
    await rename(claimed, path.join(path.dirname(f.quarantine), "original-fixture"));
    await mkdir(claimed);
    await expect(f.run()).rejects.toThrow(/identity changed/);
    expect(await has(claimed)).toBe(true);
    expect(f.ports.removeBundle).toHaveBeenCalledTimes(1);
  });

  it("retries a quarantined backup only once the consumer exits", async () => {
    const f = await fixture();
    f.ports.inUse.mockImplementation(
      async (file) => file === path.join(f.quarantine, "bundle.app"),
    );
    await expect(f.run()).resolves.toBe("in-use");
    expect(await has(path.join(f.quarantine, "bundle.app", "old-app"))).toBe(true);
    expect(f.ports.removeBundle).not.toHaveBeenCalled();
    f.ports.inUse.mockResolvedValue(false);
    await expect(f.run()).resolves.toBe("retired");
  });

  it("does not adopt or erase an unknown pre-existing quarantine", async () => {
    const f = await fixture();
    await mkdir(f.quarantine, { mode: 0o700 });
    await writeFile(path.join(f.quarantine, "unrelated"), "retained");
    await expect(f.run()).rejects.toThrow(/Unknown installed backup retirement claim/);
    expect(await has(f.oldMarker)).toBe(true);
    expect(await has(path.join(f.quarantine, "unrelated"))).toBe(true);
  });

  it("preserves the backup when current installed authority is revoked", async () => {
    const f = await fixture();
    f.assertCurrent.mockImplementationOnce(async () => {
      throw Error("superseding install");
    });
    await expect(f.run()).rejects.toThrow("superseding install");
    expect(await has(f.oldMarker)).toBe(true);
    expect(f.ports.removeBundle).not.toHaveBeenCalled();
  });
});

it("rechecks for consumers after the final history proof, including quarantine", async () => {
  const f = await fixture();
  const late = path.join(f.quarantine, "bundle.app");
  let quarantineChecks = 0;
  f.ports.inUse.mockImplementation(async (file) => file === late && ++quarantineChecks === 2);
  await expect(f.run()).resolves.toBe("in-use");
  expect(await has(late)).toBe(true);
  expect(f.ports.removeBundle).not.toHaveBeenCalled();
  f.ports.inUse.mockResolvedValue(false);
  await expect(f.run()).resolves.toBe("retired");
  expect(await has(late)).toBe(false);
  expect(await has(f.currentMarker)).toBe(true);
});

async function terminalRepairFixture() {
  const f = await fixture();
  const { p } = f;
  const hash = (algorithm: string, bytes: string) =>
    createHash(algorithm).update(bytes).digest("hex");
  const pin = async (file: string) => {
    const value = await lstat(file, { bigint: true });
    return { dev: String(value.dev), ino: String(value.ino) };
  };
  const write = (file: string, value: unknown) =>
    writeFile(file, JSON.stringify(value), { mode: 0o600 });
  const oldBytes = "old signed ZIP fixture",
    newBytes = "new signed ZIP fixture";
  const prior = { ...reference, candidateDigest: hash("sha256", oldBytes) };
  const current = {
    token: hex("c", 32),
    nextVersion: "0.16.45",
    nextRevision: hex("3", 40),
    candidateDigest: hash("sha256", newBytes),
  };
  const original = JSON.parse(await readFile(path.join(p.control, "approved-plan.json"), "utf8"));
  const base = { dev: 1, ino: 1 };
  const plan = installedMaintenancePlanSchema.parse({
    ...original,
    appReplacement: "atomic-exchange-v1",
    precommit: {
      active: base,
      archived: base,
      finalization: hex("a", 64),
      previousApproval: null,
      control: { ...base, bytes: "{}" },
    },
    approval: {
      ...original.approval,
      candidateDigest: prior.candidateDigest,
      zipSha512: hash("sha512", oldBytes),
    },
  });
  await mkdir(p.candidate, { recursive: true, mode: 0o700 });
  await writeFile(path.join(p.candidate, "payload"), "signed app fixture");
  await rm(p.backup, { recursive: true });
  const journal = path.join(p.control, "journal");
  await rm(journal, { recursive: true });
  await mkdir(journal, { mode: 0o700 });
  await write(path.join(p.control, "approved-plan.json"), plan);
  await write(path.join(p.control, "plan.json"), plan);
  const digest = maintenancePlanDigest(plan);
  const phases = maintenancePhases.map((phase) =>
    phase === "backed-up" ? "exchange-prepared" : phase,
  );
  for (const [i, phase] of phases.entries())
    await write(path.join(journal, `${String(i).padStart(2, "0")}-${phase}.json`), {
      schemaVersion: 1,
      digest,
      phase,
    });
  const parent = await pin(path.dirname(p.installed));
  const intent = {
    schemaVersion: 1,
    purpose: "installed-app-exchange",
    digest,
    parent,
    original: { dev: parent.dev, ino: "1" },
    candidate: { dev: parent.dev, ino: "2" },
  };
  await write(path.join(p.control, "app-exchange-intent.json"), intent);
  await write(path.join(p.control, "app-exchange-committed.json"), {
    schemaVersion: 1,
    digest,
    intentSha256: hash("sha256", JSON.stringify(intent)),
    repairSource: await pin(p.candidate),
  });
  const refs = path.join(p.root, "version-references-v1");
  await mkdir(refs, { mode: 0o700 });
  async function stage(target: typeof prior, bytes: string) {
    const artifact = {
      token: target.token,
      version: target.nextVersion,
      revision: target.nextRevision,
      build: "20261125.2.0",
      bytes: Buffer.byteLength(bytes),
      sha256: hash("sha256", bytes),
      sha512: hash("sha512", bytes),
    };
    const rel = `versions/${artifact.version}/${artifact.build}--${artifact.token}/candidate.zip`;
    const zip = path.join(p.root, rel);
    await mkdir(path.dirname(zip), { recursive: true, mode: 0o700 });
    await writeFile(zip, bytes, { mode: 0o600 });
    await write(path.join(path.dirname(zip), "owner-v1.json"), {
      schemaVersion: 1,
      kind: "installed-version-archive",
      artifact,
      archiveRelativePath: rel,
      deploymentIdentity: await pin(p.root),
      slotIdentity: await pin(path.dirname(zip)),
      archiveIdentity: await pin(zip),
    });
    await write(path.join(refs, target.token + ".json"), {
      schemaVersion: 1,
      kind: "installed-version-reference",
      artifact,
    });
    return zip;
  }
  const currentZip = await stage(current, newBytes),
    priorZip = await stage(prior, oldBytes);
  const authority = {
    root: p.root,
    deploymentIdentity: await pin(p.root),
    current,
    currentZipSha512: hash("sha512", newBytes),
    assertCurrent: vi.fn(async () => {}),
    assertHistorical: vi.fn(async (target) => {
      expect(target).toEqual(prior);
    }),
  };
  f.ports.verifyBundle.mockResolvedValue(plan.candidate);
  return {
    ...f,
    journal,
    prior,
    currentZip,
    priorZip,
    authority,
    run: () => retireReleasedDirectRepairCandidate(f.home, prior, authority, f.ports),
  };
}

describe("released direct maintenance repair copy", () => {
  it("retires only the historical signed repair inode, leaving both official ZIPs and live app", async () => {
    const f = await terminalRepairFixture();
    await expect(f.run()).resolves.toBe("retired");
    expect(await has(f.p.candidate)).toBe(false);
    for (const file of [
      f.currentMarker,
      f.currentZip,
      f.priorZip,
      path.join(path.dirname(f.p.candidate), ".Paseo-retiring-repair", "completed.json"),
    ])
      expect(await has(file)).toBe(true);
    await expect(f.run()).resolves.toBe("absent");
    await rm(f.priorZip);
    await expect(f.run()).resolves.toBe("absent");
    await mkdir(f.p.candidate, { mode: 0o700 });
    await expect(f.run()).rejects.toThrow(/reappeared/);
    expect(f.ports.removeBundle).toHaveBeenCalledTimes(1);
  });
  it("keeps the candidate before release, while it is current, or without the canonical ZIP", async () => {
    const f = await terminalRepairFixture();
    const current = f.authority.current;
    f.authority.current = f.prior;
    await expect(f.run()).resolves.toBe("unverified");
    f.authority.current = current;
    const released = path.join(f.journal, "11-released.json");
    const saved = await readFile(released);
    await rm(released);
    await expect(f.run()).resolves.toBe("unverified");
    await writeFile(released, saved, { mode: 0o600 });
    await rm(f.priorZip);
    await expect(f.run()).rejects.toThrow();
    expect(await has(f.p.candidate)).toBe(true);
    expect(f.ports.removeBundle).not.toHaveBeenCalled();
  });
  it("rejects substituted repair inode and keeps active consumers", async () => {
    const f = await terminalRepairFixture();
    f.ports.inUse.mockResolvedValueOnce(true);
    await expect(f.run()).resolves.toBe("in-use");
    await rename(f.p.candidate, f.p.candidate + ".detached");
    await mkdir(f.p.candidate, { mode: 0o700 });
    await expect(f.run()).rejects.toThrow(/substituted/);
    expect(await has(f.p.candidate)).toBe(true);
    expect(f.ports.removeBundle).not.toHaveBeenCalled();
  });
});
