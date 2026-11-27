import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { retireLegacyPreviousApps } from "./installed-backup-retirement.js";
import {
  maintenancePaths,
  maintenancePhases,
  maintenancePlanDigest,
  installedMaintenancePlanSchema,
} from "./installed-maintenance.js";
import { INSTALLED_MAINTENANCE_TRUST } from "@getpaseo/server/daemon-control";
import {
  readLegacyAppRetirementEdges,
  traceExactLegacyAppChain,
} from "./legacy-app-retirement-proof.js";

const paths: string[] = [];
afterEach(async () => {
  for (const dir of paths.splice(0)) await rm(dir, { recursive: true, force: true });
});
const hex = (c: string, n: number) => c.repeat(n);
const inst = (pid: number) => ({
  uid: process.getuid!(),
  home: "/home/fixture",
  serverId: "test",
  listen: "127.0.0.1:6768",
  startedAt: String(pid),
  pid,
  version: "0.15.10",
});
const recent = {
  token: hex("1", 32),
  oldRevision: hex("b", 40),
  nextRevision: hex("c", 40),
  instance: inst(3),
  original: inst(2),
  digest: hex("e", 64),
  teamId: INSTALLED_MAINTENANCE_TRUST.teamId,
};
const former = {
  ...recent,
  token: hex("2", 32),
  oldRevision: hex("a", 40),
  nextRevision: hex("b", 40),
  instance: inst(2),
  original: inst(1),
};

it("links only exact old revision AND full prior process, refuses forks and skips unrelated", () => {
  const unlinked = { ...former, token: hex("3", 32), instance: inst(859) };
  expect(
    traceExactLegacyAppChain(inst(3), recent.nextRevision, [unlinked, former, recent]),
  ).toEqual([recent, former]);
  expect(traceExactLegacyAppChain(inst(859), recent.nextRevision, [recent, former])).toEqual([]);
  expect(() =>
    traceExactLegacyAppChain(inst(3), recent.nextRevision, [
      former,
      recent,
      { ...former, token: hex("3", 32) },
    ]),
  ).toThrow("ambiguous");
});

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "paseo-legacy-edge-")));
  paths.push(root);
  const home = root;
  const installedRoot = path.join(home, ".paseo-installed");
  const dir = path.join(installedRoot, "completed-daemon-updates-v1");
  const anchor = {
    token: hex("3", 32),
    nextRevision: hex("d", 40),
    nextVersion: "0.15.12",
    candidateDigest: hex("8", 64),
  };
  const bridge = path.join(dir, anchor.token);
  await mkdir(bridge, { recursive: true, mode: 0o700 });
  const put = (entryDir: string, filename: string, data: unknown) =>
    writeFile(path.join(entryDir, filename), JSON.stringify(data), { mode: 0o600 });
  const receipt = (
    c: { token: string; nextRevision: string },
    instance: ReturnType<typeof inst>,
  ) => ({ schemaVersion: 1, token: c.token, revision: c.nextRevision, instance });
  await put(bridge, "finalization-v1.json", { priorPointer: null });
  await put(bridge, "approval.json", {
    schemaVersion: 1,
    candidateDigest: anchor.candidateDigest,
    capability: {
      schemaVersion: 1,
      ...anchor,
      oldRevision: recent.nextRevision,
      original: recent.instance,
    },
  });
  await put(bridge, "receipt.json", receipt(anchor, { ...inst(5), version: anchor.nextVersion }));
  for (const edge of [recent, former]) {
    const dst = path.join(dir, edge.token);
    await mkdir(dst, { mode: 0o700 });
    const { uid: _, ...registration } = edge.original;
    const capability = {
      schemaVersion: 1,
      token: edge.token,
      oldRevision: edge.oldRevision,
      nextRevision: edge.nextRevision,
      nextVersion: edge.instance.version,
      original: edge.original,
    };
    const approval = { schemaVersion: 1, candidateDigest: hex("9", 64), capability };
    await Promise.all([
      put(dst, "approval.json", approval),
      put(dst, "approved-update.json", {
        ...approval,
        approved: true,
        bundleId: "sh.paseo.local",
        teamId: edge.teamId,
        zipSha512: hex("8", 128),
      }),
      put(dst, "hold.json", capability),
      put(dst, "native-commit.json", {
        schemaVersion: 1,
        token: edge.token,
        revision: edge.nextRevision,
      }),
      put(dst, "receipt.json", receipt(edge, edge.instance)),
      put(dst, "registration-preimage.json", { schemaVersion: 1, approved: true, ...registration }),
      put(dst, "stopped.json", { schemaVersion: 1, token: edge.token, original: edge.original }),
    ]);
  }
  return { root: installedRoot, home, anchor, dir, put };
}

it("requires all seven exact archived records, reads only below modern genesis", async () => {
  const { root, anchor, dir, put } = await fixture();
  expect((await readLegacyAppRetirementEdges(root, anchor)).map((e) => e.token)).toEqual([
    recent.token,
    former.token,
  ]);
  await put(path.join(dir, recent.token), "native-commit.json", {
    schemaVersion: 1,
    token: recent.token,
    revision: former.nextRevision,
  });
  await expect(readLegacyAppRetirementEdges(root, anchor)).rejects.toThrow("records do not match");
  await put(path.join(dir, anchor.token), "finalization-v1.json", { priorPointer: {} });
  await expect(readLegacyAppRetirementEdges(root, anchor)).resolves.toEqual([]);
});

it("does not let a foreign earlier artifact starve a different exact signed predecessor", async () => {
  const { home, anchor } = await fixture();
  const current = {
    ...anchor,
    token: hex("4", 32),
    nextVersion: "0.16.40",
    nextRevision: hex("5", 40),
  };
  const a = maintenancePaths(home, recent.token),
    b = maintenancePaths(home, former.token);
  await mkdir(a.backup, { recursive: true, mode: 0o700 });
  await mkdir(b.backup, { mode: 0o700 });
  await mkdir(a.installed, { mode: 0o700 });
  const unknown = path.join(path.dirname(a.backup), `.Paseo-previous-${hex("8", 32)}.app`);
  await mkdir(unknown, { mode: 0o700 });
  const bytes = async (file: string) =>
    await import("node:fs/promises").then((fs) => fs.lstat(file).catch(() => null));
  const proof = vi.fn(async (file: string) => ({
    version: "0.15.10",
    revision: file === a.backup ? hex("9", 40) : former.oldRevision,
    digest: hex("6", 64),
    asarSha256: hex("6", 64),
  }));
  const returned = await retireLegacyPreviousApps(home, anchor, current, async () => {}, {
    readBuild: async (file) => (file === a.installed ? "20261124.8.0" : "0.15.10"),
    verifyBundle: proof,
    inUse: async () => false,
  });
  expect(returned.map((x) => [x.token, x.result])).toEqual([
    [recent.token, "unverified"],
    [former.token, "retired"],
  ]);
  expect(await bytes(a.backup)).toBeTruthy();
  expect(await bytes(a.installed)).toBeTruthy();
  expect(await bytes(unknown)).toBeTruthy();
  expect(await bytes(b.backup)).toBeNull();
});

it("seals a claim after interruption immediately following physical removal", async () => {
  const { home, anchor } = await fixture();
  const current = {
    ...anchor,
    token: hex("4", 32),
    nextVersion: "0.16.40",
    nextRevision: hex("5", 40),
  };
  const p = maintenancePaths(home, recent.token);
  await mkdir(p.backup, { recursive: true, mode: 0o700 });
  await mkdir(p.installed, { mode: 0o700 });
  const q = path.join(path.dirname(p.backup), `.Paseo-retiring-legacy-${recent.token}`);
  const removed = vi.fn(async (file: string) => {
    await rm(file, { recursive: true });
    throw Error("interrupted");
  });
  const ports = {
    readBuild: async (file: string) => (file === p.installed ? "20261124.8.0" : "0.15.10"),
    verifyBundle: async () => ({
      version: "0.15.10",
      revision: recent.oldRevision,
      digest: hex("6", 64),
      asarSha256: hex("6", 64),
    }),
    inUse: async () => false,
    removeBundle: removed,
  };
  const run = () => retireLegacyPreviousApps(home, anchor, current, async () => {}, ports);
  expect((await run()).map((r) => r.result)).toEqual(["unverified"]);
  expect((await run()).map((r) => r.result)).toEqual(["retired"]);
  expect((await run()).map((r) => r.result)).toEqual(["absent"]);
  expect(removed).toHaveBeenCalledTimes(1);
  await mkdir(path.join(q, "bundle.app"), { mode: 0o700 });
  expect((await run()).map((r) => r.result)).toEqual(["unverified"]);
  expect(removed).toHaveBeenCalledTimes(1);
});

async function singularFixture(released: boolean) {
  const f = await fixture();
  const archive = path.join(f.dir, recent.token);
  const control = path.join(f.root, "maintenance-v1");
  const journal = path.join(control, "journal");
  await mkdir(journal, { recursive: true, mode: 0o700 });
  const bundle = (revision: string) => ({
    revision,
    version: "0.15.10",
    digest: hex("6", 64),
    asarSha256: hex("6", 64),
  });
  const approval = JSON.parse(await readFile(path.join(archive, "approved-update.json"), "utf8"));
  const receipt = JSON.parse(await readFile(path.join(archive, "receipt.json"), "utf8"));
  const snapshot = { dev: 1, ino: 1, bytes: "{}" };
  const plan = installedMaintenancePlanSchema.parse({
    schemaVersion: 1,
    purpose: "installed-maintenance",
    previous: { token: hex("9", 32), files: {} },
    registration: snapshot,
    previousOffer: snapshot,
    originalWorkerPid: 100,
    approval,
    installed: bundle(recent.oldRevision),
    candidate: bundle(recent.nextRevision),
  });
  await f.put(control, "approved-plan.json", plan);
  const digest = maintenancePlanDigest(plan);
  for (const [i, phase] of maintenancePhases.entries()) {
    if (!released && phase === "released") continue;
    await f.put(journal, `${String(i).padStart(2, "0")}-${phase}.json`, {
      schemaVersion: 1,
      digest,
      phase,
    });
  }
  await f.put(control, "release-intent.json", { schemaVersion: 1, digest });
  await f.put(control, "ready.json", {
    schemaVersion: 1,
    digest,
    receipt,
    candidate: plan.candidate,
  });
  const latest = maintenancePaths(f.home, recent.token);
  const older = maintenancePaths(f.home, former.token);
  await mkdir(latest.backup, { recursive: true, mode: 0o700 });
  await mkdir(older.backup, { mode: 0o700 });
  await mkdir(latest.installed, { mode: 0o700 });
  const current = {
    ...f.anchor,
    token: hex("4", 32),
    nextVersion: "0.15.10",
    nextRevision: hex("5", 40),
  };
  const run = () =>
    retireLegacyPreviousApps(f.home, f.anchor, current, async () => {}, {
      verifyBundle: async (file) =>
        bundle(file === latest.backup ? recent.oldRevision : former.oldRevision),
      inUse: async () => false,
      readBuild: async (file) => (file === latest.installed ? "20261124.9.0" : "20261115.2.0"),
    });
  return { ...f, control, journal, latest, older, run, receipt, digest };
}

it("retires multiple generations, including same version older builds with a released singular owner", async () => {
  const f = await singularFixture(true);
  expect((await f.run()).map((x) => x.result)).toEqual(["retired", "retired"]);
  expect((await f.run()).map((x) => x.result)).toEqual(["absent", "absent"]);
  expect(
    (await readFile(path.join(f.control, "approved-plan.json"), "utf8")).length,
  ).toBeGreaterThan(0);
});

it("preserves an active singular owner but still retires a different generation", async () => {
  const f = await singularFixture(false);
  const result = await f.run();
  expect(result.map((x) => x.result)).toEqual(["unverified", "retired"]);
  expect(result[0]?.error).toEqual(
    Error("Original maintenance is not a completed legacy replacement"),
  );
});

it("rejects a corrupted terminal singular ready receipt but does not starve an earlier generation", async () => {
  const f = await singularFixture(true);
  await f.put(f.control, "ready.json", {
    schemaVersion: 1,
    digest: f.digest,
    receipt: { ...f.receipt, token: former.token },
  });
  expect((await f.run()).map((x) => x.result)).toEqual(["unverified", "retired"]);
});

it("keeps the exact newer prefix when an earlier historical proof is corrupt or ambiguous", async () => {
  const f = await fixture();
  await f.put(path.join(f.dir, former.token), "native-commit.json", { corrupt: true });
  const onBlocked = vi.fn();
  expect(
    (await readLegacyAppRetirementEdges(f.root, f.anchor, onBlocked)).map((e) => e.token),
  ).toEqual([recent.token]);
  expect(onBlocked).toHaveBeenCalledExactlyOnceWith(
    Error("Historical predecessor records do not match"),
  );
  const duplicate = path.join(f.dir, hex("7", 32));
  await mkdir(duplicate, { mode: 0o700 });
  await f.put(duplicate, "approved-update.json", {});
  await f.put(duplicate, "receipt.json", {
    schemaVersion: 1,
    token: hex("7", 32),
    revision: former.nextRevision,
    instance: former.instance,
  });
  expect(
    (await readLegacyAppRetirementEdges(f.root, f.anchor, onBlocked)).map((e) => e.token),
  ).toEqual([recent.token]);
  expect(onBlocked).toHaveBeenLastCalledWith(Error("Historical predecessor handoff is ambiguous"));
});

it("does not ignore an unreadable receipt claiming the same traversed revision", async () => {
  const f = await fixture();
  const duplicate = path.join(f.dir, hex("7", 32));
  await mkdir(duplicate, { mode: 0o700 });
  const formerOffer = JSON.parse(
    await readFile(path.join(f.dir, former.token, "approved-update.json"), "utf8"),
  );
  await f.put(duplicate, "approved-update.json", {
    ...formerOffer,
    capability: {
      ...formerOffer.capability,
      token: hex("7", 32),
    },
  });
  await f.put(duplicate, "receipt.json", { bad: true });
  const blocked = vi.fn();
  expect(
    (await readLegacyAppRetirementEdges(f.root, f.anchor, blocked)).map((e) => e.token),
  ).toEqual([recent.token]);
  expect(blocked).toHaveBeenCalledExactlyOnceWith(
    Error("Unreadable legacy receipt prevents proving a unique handoff"),
  );
  await f.put(duplicate, "approved-update.json", {
    ...formerOffer,
    capability: {
      ...formerOffer.capability,
      token: hex("7", 32),
      nextRevision: hex("9", 40),
    },
  });
  blocked.mockClear();
  expect(
    (await readLegacyAppRetirementEdges(f.root, f.anchor, blocked)).map((e) => e.token),
  ).toEqual([recent.token, former.token]);
  expect(blocked).not.toHaveBeenCalled();
});
