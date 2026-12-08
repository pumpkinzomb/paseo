import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { retireReleasedDirectRepairCandidate } from "./installed-backup-retirement.js";
import {
  installedMaintenancePlanSchema,
  maintenancePaths,
  maintenancePhases,
  maintenancePlanDigest,
} from "./installed-maintenance.js";

vi.mock("@getpaseo/server/daemon-control", async () => ({
  ...(await import("../../../server/src/server/installed-version-archive-reader.js")),
}));

const homes: string[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

const digest = (value: string, algorithm: "sha256" | "sha512" = "sha256") =>
  createHash(algorithm).update(value).digest("hex");
const inode = async (pathname: string) => {
  const s = await lstat(pathname, { bigint: true });
  return { dev: String(s.dev), ino: String(s.ino) };
};
const write = (f: string, contents: unknown) =>
  writeFile(f, JSON.stringify(contents), { mode: 0o600 });

async function fixture(
  storage: "versioned" | "legacy" = "legacy",
  { sameVersion = false, candidateBuild = "20261208.6.0" } = {},
) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "neko-backup-retirement-")));
  homes.push(home);
  const target = {
    token: "2".repeat(32),
    candidateDigest: "a".repeat(64),
    nextRevision: "b".repeat(40),
    nextVersion: sameVersion ? "0.20.2" : "0.19.3",
  };
  const p = maintenancePaths(home, target.token);
  const payload = "verified current archive fixture";
  const current = {
    token: "3".repeat(32),
    candidateDigest: digest(payload),
    nextRevision: "c".repeat(40),
    nextVersion: "0.20.2",
  };
  const currentZipSha512 = digest(payload, "sha512");
  const build = "20261208.9.0";
  const archiveRelativePath =
    storage === "versioned"
      ? `versions/${current.nextVersion}/${build}--${current.token}/candidate.zip`
      : `candidates/${current.token}/candidate.zip`;
  const zip = path.join(p.root, archiveRelativePath);
  const dir = (f: string) => mkdir(f, { recursive: true, mode: 0o700 });
  const slot = path.dirname(zip);
  const refs = path.join(p.root, "version-references-v1");
  await Promise.all([
    dir(p.installed),
    dir(p.candidate),
    dir(path.join(p.control, "journal")),
    dir(slot),
    dir(refs),
  ]);
  await writeFile(zip, payload, { mode: 0o600 });
  const deploymentIdentity = await inode(p.root);
  if (storage === "versioned") {
    const artifact = {
      token: current.token,
      version: current.nextVersion,
      revision: current.nextRevision,
      build,
      sha256: current.candidateDigest,
      sha512: currentZipSha512,
      bytes: Buffer.byteLength(payload),
    };
    await write(path.join(refs, current.token + ".json"), {
      schemaVersion: 1,
      kind: "installed-version-reference",
      artifact,
    });
    await write(path.join(slot, "owner-v1.json"), {
      schemaVersion: 1,
      kind: "installed-version-archive",
      artifact,
      archiveRelativePath,
      deploymentIdentity,
      slotIdentity: await inode(slot),
      archiveIdentity: await inode(zip),
    });
  }
  const installed = {
    revision: "d".repeat(40),
    version: "0.18.22",
    digest: "3".repeat(64),
    asarSha256: "4".repeat(64),
  };
  const candidate = {
    revision: target.nextRevision,
    version: target.nextVersion,
    digest: "5".repeat(64),
    asarSha256: "6".repeat(64),
  };
  const snapshot = { dev: 1, ino: 2, bytes: "fixture" };
  const plan = installedMaintenancePlanSchema.parse({
    schemaVersion: 1,
    purpose: "installed-maintenance",
    appReplacement: "atomic-exchange-v1",
    previous: { token: "1".repeat(32), files: {} },
    registration: snapshot,
    previousOffer: snapshot,
    precommit: {
      finalized: true,
      active: { dev: snapshot.dev, ino: snapshot.ino },
      archived: { dev: snapshot.dev, ino: snapshot.ino },
      finalization: "c".repeat(64),
      previousApproval: null,
      control: snapshot,
    },
    originalWorkerPid: 20,
    installed,
    candidate,
    approval: {
      schemaVersion: 1,
      approved: true,
      teamId: "A1B2C3D4E5",
      bundleId: "sh.paseo.local",
      candidateDigest: target.candidateDigest,
      zipSha512: "0".repeat(128),
      capability: {
        schemaVersion: 1,
        token: target.token,
        oldRevision: installed.revision,
        nextRevision: target.nextRevision,
        nextVersion: target.nextVersion,
        original: {
          uid: process.getuid!(),
          home,
          serverId: "fixture",
          pid: 10,
          startedAt: "then",
          listen: "127.0.0.1:12345",
          version: installed.version,
        },
      },
    },
  });
  const planHash = maintenancePlanDigest(plan);
  await Promise.all([
    write(path.join(p.control, "approved-plan.json"), plan),
    write(path.join(p.control, "plan.json"), plan),
    ...maintenancePhases.map((raw, i) => {
      const phase = raw === "backed-up" ? "exchange-prepared" : raw;
      return write(path.join(p.control, "journal", `${String(i).padStart(2, "0")}-${phase}.json`), {
        schemaVersion: 1,
        digest: planHash,
        phase,
      });
    }),
  ]);
  const repairSource = await inode(p.candidate);
  const intent = {
    schemaVersion: 1,
    purpose: "installed-app-exchange",
    digest: planHash,
    parent: await inode(path.dirname(p.installed)),
    original: { dev: repairSource.dev, ino: "0" },
    candidate: { dev: repairSource.dev, ino: "1" },
  };
  await write(path.join(p.control, "app-exchange-intent.json"), intent);
  await write(path.join(p.control, "app-exchange-committed.json"), {
    schemaVersion: 1,
    digest: planHash,
    intentSha256: digest(JSON.stringify(intent)),
    repairSource,
  });
  const authority = {
    root: p.root,
    deploymentIdentity,
    current,
    currentZipSha512,
    assertCurrent: vi.fn(async () => {}),
    assertHistorical: vi.fn(async () => {}),
  };
  const ports = {
    verifyBundle: vi.fn(async () => candidate),
    inUse: vi.fn(async (_file: string) => false),
    readBuild: vi.fn(async (file: string) => (file === p.installed ? build : candidateBuild)),
  };
  const retire = () => retireReleasedDirectRepairCandidate(home, target, authority, ports);
  return { p, payload, zip, target, authority, ports, retire };
}

it.each(["legacy", "versioned"] as const)(
  "retires a proved old repair app with a %s current ZIP and no historical ZIP",
  async (storage) => {
    const f = await fixture(storage);
    await expect(
      lstat(path.join(path.dirname(f.p.candidate), "candidate.zip")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(f.retire()).resolves.toBe("retired");
    expect(f.authority.assertHistorical).toHaveBeenCalledWith(f.target);
    await expect(lstat(f.p.candidate)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(f.p.installed)).resolves.toBeDefined();
    await expect(readFile(f.zip, "utf8")).resolves.toBe(f.payload);
    await expect(f.retire()).resolves.toBe("absent");
  },
);

it("leaves the old app if current recovery bytes are wrong", async () => {
  const f = await fixture();
  await writeFile(f.zip, "different current payload");
  await expect(f.retire()).rejects.toThrow();
  await expect(lstat(f.p.candidate)).resolves.toBeDefined();
  expect(f.ports.verifyBundle).not.toHaveBeenCalled();
});

it("leaves the old app if its signature proof differs or it is in use", async () => {
  const f = await fixture();
  f.ports.verifyBundle.mockResolvedValueOnce({
    revision: "f".repeat(40),
    version: "0.19.3",
    digest: "a".repeat(64),
    asarSha256: "b".repeat(64),
  });
  await expect(f.retire()).rejects.toThrow("Previous signed app does not match");
  f.ports.inUse.mockResolvedValue(true);
  await expect(f.retire()).resolves.toBe("in-use");
  await expect(lstat(f.p.candidate)).resolves.toBeDefined();
});

it("refuses retirement if the exact current ZIP changes after initial validation", async () => {
  const f = await fixture();
  f.ports.inUse.mockImplementationOnce(async () => {
    await writeFile(f.zip, "replacement during process probe");
    return false;
  });
  await expect(f.retire()).rejects.toThrow("Current repair ZIP or owner changed");
  await expect(lstat(f.p.candidate)).resolves.toBeDefined();
});

it("retires an older same-version signed build but not a later build", async () => {
  const old = await fixture("legacy", { sameVersion: true });
  await expect(old.retire()).resolves.toBe("retired");
  const later = await fixture("legacy", { sameVersion: true, candidateBuild: "20261208.10.0" });
  await expect(later.retire()).rejects.toThrow("does not have an older signed build");
  await expect(lstat(later.p.candidate)).resolves.toBeDefined();
});
