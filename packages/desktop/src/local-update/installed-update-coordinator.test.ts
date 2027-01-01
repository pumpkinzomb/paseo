import { existsSync } from "node:fs";
import { readFinalizedInstalledHandoff } from "../../../server/src/server/installed-update-finalization.js";
import * as mountedArchive from "../../../server/src/server/installed-archive-volume.js";
import { createHash } from "node:crypto";
import {
  downloadNativeSquirrelUpdate,
  requestDownloadedSquirrelInstall,
  requestNativeSquirrelInstall,
} from "./squirrel-apply.js";
import { PrecommitUpdateRejected, UpdateRuntimeBusy } from "./precommit-rejected.js";
import { retireReleasedMaintenanceBackup } from "./installed-backup-retirement.js";
import {
  maintenancePaths,
  maintenancePhases,
  maintenancePlanDigest,
  installedMaintenancePlanSchema,
} from "./installed-maintenance.js";
import type { ExactDaemonUpdate } from "./installed-daemon-handoff.js";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
const state = vi.hoisted(() => ({
  cleanupHistory: false,
  home: "",
  appPath: "",
  version: "1.0.0",
  signed: true,
  prepare: vi.fn(),
  resume: vi.fn(),
  read: vi.fn(),
  resolveOffline: vi.fn(),
  finalizeOffline: vi.fn(),
  verifyOfflineTerminals: vi.fn(),
  verifyOfflinePort: vi.fn(),
  candidates: vi.fn<(input: unknown) => Promise<unknown[]>>(async () => []),
  retention: vi.fn<(input: unknown, token?: string) => Promise<unknown>>(async () => null),
  retire: vi.fn(async (_input: { revalidate(): Promise<unknown> }) => undefined),
  retireArchive: vi.fn(async () => []),
  retireOlderByVersion: vi.fn(async () => null),
  warn: vi.fn(),
  info: vi.fn(),
  retireBackups: vi.fn(async (_input: { userHome: string }) => {}),
  legacyBatch: vi.fn<
    (
      input: unknown,
      cursor: null | { currentToken: string; afterToken: string },
    ) => Promise<null | {
      more: boolean;
      cursor: null | { currentToken: string; afterToken: string };
    }>
  >(async () => null),
}));
vi.mock("../profile/registered-port-vacancy.js", () => ({
  assertRegisteredPortVacant: state.verifyOfflinePort,
}));
vi.mock("electron-log/main", () => ({
  default: { warn: state.warn, info: state.info, error: vi.fn() },
}));
vi.mock("electron", () => ({
  app: {
    isPackaged: true,
    getAppPath: () => state.appPath,
    getVersion: () => state.version,
    commandLine: {
      hasSwitch: (key: string) => key === "paseo-cleanup-history" && state.cleanupHistory,
    },
  },
  autoUpdater: {},
}));
vi.mock("node:os", async (original) => {
  const actual = await original<typeof import("node:os")>();
  return { ...actual, default: { ...actual, homedir: () => state.home } };
});
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const execFile = (
    command: unknown,
    rawArgs: unknown,
    options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    if (command !== "/usr/bin/codesign")
      return Reflect.apply(actual.execFile, actual, [command, rawArgs, options, callback]);
    const args = rawArgs as string[];
    const requirement = args[args.indexOf("-R") + 1];
    callback(
      state.signed && requirement.startsWith("=anchor apple generic")
        ? null
        : Error("invalid signature or requirement syntax"),
      "",
      "",
    );
  };
  // Preserve Node's multi-result promisify contract for the real process inspector.
  Object.defineProperty(execFile, Symbol.for("nodejs.util.promisify.custom"), {
    value: (...args: unknown[]) =>
      new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        Reflect.apply(execFile, undefined, [
          ...args,
          (error: Error | null, stdout: string, stderr: string) => {
            if (error) reject(error);
            else resolve({ stdout, stderr });
          },
        ]);
      }),
  });
  return { ...actual, execFile };
});
vi.mock("@getpaseo/server/daemon-control", async () => ({
  ...(await import("../../../server/src/server/installed-version-archive-lease.js")),
  readDaemonInstance: state.read,
  assertNoInstalledMaintenanceTerminals: state.verifyOfflineTerminals,
  resolveStartupReleasedOfflineCompletion: state.resolveOffline,
  listInstalledRetentionCandidates: state.candidates,
  recordInstalledRetentionEligibility: state.retention,
  resolveInstalledVersionArchive: (
    await import("../../../server/src/server/installed-version-archive-reader.js")
  ).resolveInstalledVersionArchive,
  InstalledUpdateFinalizationBusy: (
    await import("../../../server/src/server/installed-update-finalization.js")
  ).InstalledUpdateFinalizationBusy,
  finalizeCompletedInstalledUpdate: async (
    input: Parameters<
      typeof import("../../../server/src/server/installed-update-finalization.js").finalizeCompletedInstalledUpdate
    >[0],
    ports: unknown,
  ) =>
    input.releasedOfflineRecovery
      ? await state.finalizeOffline(input, ports)
      : await (
          await import("../../../server/src/server/installed-update-finalization.js")
        ).finalizeCompletedInstalledUpdate(input),
}));
vi.mock("./installed-backup-retirement.js", async (original) => ({
  ...(await original<typeof import("./installed-backup-retirement.js")>()),
  retireFinalizedInstalledBackups: state.retireBackups,
}));
vi.mock("./installed-version-retirement.js", () => ({
  retireFinalizedInstalledVersionArchives: state.retireArchive,
  retireOlderInstalledBuildsByVersion: state.retireOlderByVersion,
  retireFinalizedBareLegacyBatch: state.legacyBatch,
}));
vi.mock("./installed-extract-retirement.js", () => ({
  retireOwnedVerificationExtract: state.retire,
}));
vi.mock("./official-daemon-lifecycle.js", () => ({
  createOfficialDaemonLifecycle: () => ({
    readExactInstance: state.read,
    startApprovedRevision: vi.fn(),
  }),
}));
vi.mock("./installed-handoff-split.js", () => ({
  prepareInstalledReplacement: state.prepare,
  resumeInstalledReplacement: state.resume,
}));
vi.mock("./squirrel-apply.js", () => ({
  requestNativeSquirrelInstall: vi.fn(),
  downloadNativeSquirrelUpdate: vi.fn(),
  requestDownloadedSquirrelInstall: vi.fn(),
}));
import {
  createInstalledUpdateCoordinator,
  createLiveInstalledUpdateCoordinator,
} from "./installed-update-coordinator.js";
let approval: Record<string, unknown>;
const originalResources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
beforeEach(async () => {
  vi.clearAllMocks();
  state.cleanupHistory = false;
  state.retireBackups.mockReset().mockResolvedValue(undefined);
  state.retention.mockResolvedValue(null);
  state.candidates.mockResolvedValue([]);
  state.retire.mockResolvedValue(undefined);
  state.legacyBatch.mockReset().mockResolvedValue(null);
  state.signed = true;
  state.version = "1.0.0";
  state.home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paseo-coordinator-")));
  state.appPath = path.join(state.home, "Neko Agent.app", "Contents", "Resources", "app.asar");
  await fs.mkdir(state.appPath, { recursive: true });
  const resources = path.dirname(state.appPath);
  Object.defineProperty(process, "resourcesPath", { configurable: true, value: resources });
  await fs.writeFile(
    path.join(resources, "neko-dependencies.cjs"),
    "exports.checkArchive = async file => require('node:fs/promises').access(file); exports.prepareHost = async () => ({});",
  );
  await fs.writeFile(
    path.join(state.appPath, "package.json"),
    JSON.stringify({
      paseoDistribution: { sourceRevision: "b".repeat(40), updatePolicy: "local-only" },
    }),
  );
  await fs.mkdir(path.join(state.home, ".paseo-installed"), { mode: 0o700 });
  approval = {
    schemaVersion: 1,
    approved: true,
    teamId: "ABCDEFGHIJ",
    bundleId: "sh.paseo.local",
    candidateDigest: "d".repeat(64),
    zipSha512: "e".repeat(128),
    capability: {
      schemaVersion: 1,
      token: "a".repeat(32),
      oldRevision: "b".repeat(40),
      nextRevision: "c".repeat(40),
      nextVersion: "1.1.0",
      original: {
        uid: process.getuid!(),
        home: state.home,
        serverId: "srv_test",
        pid: 100,
        startedAt: "old",
        listen: "127.0.0.1:12345",
        version: "1.0.0",
      },
    },
  };
});
afterEach(async () => {
  if (originalResources) Object.defineProperty(process, "resourcesPath", originalResources);
  else Reflect.deleteProperty(process, "resourcesPath");
  await fs.rm(state.home, { recursive: true, force: true });
});
async function approve() {
  await fs.writeFile(
    path.join(state.home, ".paseo-installed", "approved-update.json"),
    JSON.stringify(approval),
    { mode: 0o600 },
  );
}
it("absent fixed approval disables coordinator without daemon calls", async () => {
  expect(await createInstalledUpdateCoordinator()).toBeNull();
  expect(state.read).not.toHaveBeenCalled();
});
it("invalid signature denies coordinator even with private approved record", async () => {
  await approve();
  state.signed = false;
  await expect(createInstalledUpdateCoordinator()).rejects.toThrow("invalid signature");
  expect(state.prepare).not.toHaveBeenCalled();
});
it("old startup no-op and wrong renderer token cannot start handoff", async () => {
  await approve();
  const coordinator = await createInstalledUpdateCoordinator();
  await coordinator!.resumeIfPending();
  expect(state.resume).not.toHaveBeenCalled();
  expect((await coordinator!.driver.readStatus()).candidate).toBeUndefined();
  await expect(coordinator!.driver.requestUpdate("f".repeat(64))).rejects.toThrow("Unapproved");
  expect(state.prepare).not.toHaveBeenCalled();
});
it("incomplete hold blocks startup and removes offer", async () => {
  await approve();
  const coordinator = await createInstalledUpdateCoordinator();
  await fs.writeFile(
    path.join(state.home, ".paseo-installed", "daemon-update-v1", "hold.json"),
    JSON.stringify(approval.capability),
    { mode: 0o600 },
  );
  expect((await coordinator!.driver.readStatus()).candidate).toBeUndefined();
  await expect(coordinator!.resumeIfPending()).rejects.toThrow("Incomplete");
  expect(state.resume).not.toHaveBeenCalled();
});

async function approvedArchive() {
  const c = approval.capability as ExactDaemonUpdate;
  const dir = path.join(state.home, ".paseo-installed", "candidates", c.token);
  await fs.mkdir(path.dirname(dir), { mode: 0o700, recursive: true });
  await fs.mkdir(dir, { mode: 0o700 });
  const bytes = Buffer.from("fixture-archive");
  await fs.writeFile(path.join(dir, "candidate.zip"), bytes, { mode: 0o600 });
  approval.candidateDigest = createHash("sha256").update(bytes).digest("hex");
  approval.zipSha512 = createHash("sha512").update(bytes).digest("hex");
  await approve();
  state.read.mockResolvedValue(c.original);
}
it("offers and sends only the exact versioned slot to native Apply when a reference exists", async () => {
  await approvedArchive();
  const c = approval.capability as ExactDaemonUpdate;
  const root = path.join(state.home, ".paseo-installed");
  const legacy = path.join(root, "candidates", c.token, "candidate.zip");
  const payload = await fs.readFile(legacy);
  const build = "20261121.3.0";
  const relative = `versions/${c.nextVersion}/${build}--${c.token}/candidate.zip`;
  const slot = path.dirname(path.join(root, relative));
  const zip = path.join(root, relative);
  const artifact = {
    token: c.token,
    version: c.nextVersion,
    revision: c.nextRevision,
    build,
    bytes: payload.length,
    sha256: approval.candidateDigest,
    sha512: approval.zipSha512,
  };
  await fs.mkdir(slot, { mode: 0o700, recursive: true });
  await fs.rename(legacy, zip);
  const identify = async (p: string) => {
    const { dev, ino } = await fs.lstat(p, { bigint: true });
    return { dev: String(dev), ino: String(ino) };
  };
  const archiveIdentity = await identify(zip);
  await fs.writeFile(
    path.join(slot, "owner-v1.json"),
    JSON.stringify({
      schemaVersion: 1,
      kind: "installed-version-archive",
      artifact,
      archiveRelativePath: relative,
      deploymentIdentity: await identify(root),
      slotIdentity: await identify(slot),
      archiveIdentity,
    }),
    { mode: 0o600 },
  );
  const refs = path.join(root, "version-references-v1");
  await fs.mkdir(refs, { mode: 0o700 });
  const ref = path.join(refs, `${c.token}.json`);
  await fs.writeFile(
    ref,
    JSON.stringify({
      schemaVersion: 1,
      kind: "installed-version-reference",
      artifact,
    }),
    { mode: 0o600 },
  );
  const coordinator = (await createInstalledUpdateCoordinator())!;
  expect((await coordinator.driver.readStatus()).candidate?.token).toBe(artifact.sha256);
  const archiveLock = path.join(root, ".version-archive-exclusive-v1.lock");
  const stop = vi.fn(async () => {
    expect((await fs.stat(archiveLock)).isFile()).toBe(true);
    await fs.writeFile(
      path.join(root, "daemon-update-v1", "stopped.json"),
      JSON.stringify({ schemaVersion: 1, token: c.token, original: c.original }),
      { mode: 0o600 },
    );
    state.read.mockResolvedValue(null);
  });
  state.prepare.mockImplementationOnce(async (_host, withArchive) => withArchive(stop));
  vi.mocked(downloadNativeSquirrelUpdate).mockImplementationOnce(async (input) => {
    expect((await fs.stat(archiveLock)).isFile()).toBe(true);
    await input.assertDurableHandoffReady();
    input.onReaderOpened?.(Promise.resolve());
  });
  vi.mocked(requestDownloadedSquirrelInstall).mockImplementationOnce(() => {
    expect(requireNoArchiveLease()).toBe(true);
    return { state: "handoff-requested" };
  });
  function requireNoArchiveLease() {
    return !existsSync(archiveLock);
  }
  await coordinator.driver.requestUpdate(artifact.sha256 as string);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(downloadNativeSquirrelUpdate).toHaveBeenCalledWith(
    expect.objectContaining({
      archive: expect.objectContaining({
        directory: slot,
        archiveIdentity,
        sha512: artifact.sha512,
      }),
    }),
  );
  // Even the still-healthy legacy bytes cannot rescue an explicitly invalid reference.
  await fs.writeFile(legacy, payload, { mode: 0o600 });
  await fs.writeFile(ref, "{}");
  const fresh = (await createInstalledUpdateCoordinator())!;
  expect((await fresh.driver.readStatus()).candidate).toBeUndefined();
  await expect(fresh.driver.requestUpdate(artifact.sha256 as string)).rejects.toThrow(
    "Invalid explicit installed archive reference",
  );
});

it("offers retry after a proven precommit rejection but not after uncertain handoff failure", async () => {
  await approvedArchive();
  const coordinator = (await createInstalledUpdateCoordinator())!;
  state.prepare.mockRejectedValueOnce(new PrecommitUpdateRejected(Error("runtime veto")));
  await expect(
    coordinator.driver.requestUpdate(approval.candidateDigest as string),
  ).rejects.toThrow("preparation");
  expect(await coordinator.driver.readStatus()).toMatchObject({
    phase: "idle",
    failure: { code: "blocked", retryable: true },
    candidate: { token: approval.candidateDigest },
  });
  state.prepare.mockRejectedValueOnce(Error("shutdown outcome unknown"));
  await expect(
    coordinator.driver.requestUpdate(approval.candidateDigest as string),
  ).rejects.toThrow("unknown");
  expect(await coordinator.driver.readStatus()).toMatchObject({
    phase: "failed",
    failure: { code: "recovery_required", retryable: false },
  });
});

it("live packaged coordinator discovers a later trusted archive without startup recovery or daemon work", async () => {
  const live = (await createLiveInstalledUpdateCoordinator())!;
  await live.resumeIfPending();
  expect((await live.driver.readStatus()).candidate).toBeUndefined();
  await approvedArchive();
  expect((await live.driver.readStatus()).candidate?.token).toBe(approval.candidateDigest);
  expect(state.prepare).not.toHaveBeenCalled();
  expect(state.resume).not.toHaveBeenCalled();
  await fs.unlink(path.join(state.home, ".paseo-installed", "approved-update.json"));
  expect((await live.driver.readStatus()).candidate).toBeUndefined();
});
it("live discovery rejects a later unsigned approval instead of exposing a stale offer", async () => {
  const live = (await createLiveInstalledUpdateCoordinator())!;
  await approvedArchive();
  state.signed = false;
  await expect(live.driver.readStatus()).rejects.toThrow("signature");
  await expect(live.driver.requestUpdate(approval.candidateDigest as string)).rejects.toThrow(
    "signature",
  );
  expect(state.prepare).not.toHaveBeenCalled();
});

it("reports a foreign update-control descriptor distinctly before sending any mailbox request", async () => {
  await approvedArchive();
  const root = path.join(state.home, ".paseo-installed", "update-control");
  await fs.mkdir(root, { mode: 0o700 });
  await fs.writeFile(
    path.join(root, "descriptor.json"),
    JSON.stringify({
      version: 1,
      generation: "11111111-1111-4111-8111-111111111111",
      daemonIdentity: "foreign",
      workerPid: 999,
      serverId: "srv_e2e_worker_0",
      instance: { uid: process.getuid!(), pid: 999, startedAt: "foreign" },
      capabilities: { daemonCommit: true },
    }),
    { mode: 0o600 },
  );
  const original = (approval.capability as ExactDaemonUpdate).original;
  state.read.mockResolvedValue(original);
  state.prepare.mockImplementationOnce(async (host) => {
    try {
      await host.verifyAdmission();
    } catch (error) {
      throw new PrecommitUpdateRejected(error);
    }
  });
  const coordinator = (await createInstalledUpdateCoordinator())!;
  await expect(
    coordinator.driver.requestUpdate(approval.candidateDigest as string),
  ).rejects.toThrow("preparation");
  expect(await coordinator.driver.readStatus()).toMatchObject({
    phase: "idle",
    failure: { code: "blocked", retryable: true, reason: "transport_mismatch" },
  });
  expect((await fs.readdir(root)).sort()).toEqual(["descriptor.json"]);
});

it("A to B to C offers successive signed updates only after proven completion, and applies only on click", async () => {
  state.cleanupHistory = true;
  const root = path.join(state.home, ".paseo-installed"),
    transaction = path.join(root, "daemon-update-v1");
  const record = ({ uid: _uid, ...fields }: ExactDaemonUpdate["original"]) => ({
    schemaVersion: 1,
    approved: true,
    ...fields,
  });
  const write = (name: string, value: unknown, directory = transaction) =>
    fs.writeFile(path.join(directory, name), JSON.stringify(value), { mode: 0o600 });
  const setApp = async (revision: string, version: string) => {
    state.version = version;
    await fs.writeFile(
      path.join(state.appPath, "package.json"),
      JSON.stringify({
        paseoDistribution: { sourceRevision: revision, updatePolicy: "local-only" },
      }),
    );
  };
  const finish = async (c: ExactDaemonUpdate, pid: number) => {
    const instance = { ...c.original, pid, startedAt: `started-${pid}`, version: c.nextVersion };
    await write("registration-preimage.json", record(c.original));
    await write("receipt.json", {
      schemaVersion: 1,
      token: c.token,
      revision: c.nextRevision,
      instance,
    });
    await write("daemon.json", record(instance), root);
    state.read.mockResolvedValue(instance);
    await setApp(c.nextRevision, c.nextVersion);
    return instance;
  };
  await approvedArchive();
  const first = structuredClone(approval.capability) as ExactDaemonUpdate;
  state.prepare.mockImplementation(async () => {
    const c = approval.capability as ExactDaemonUpdate;
    await write("approval.json", {
      schemaVersion: 1,
      candidateDigest: approval.candidateDigest,
      capability: c,
    });
    await write("hold.json", c);
    await write("stopped.json", { schemaVersion: 1, token: c.token, original: c.original });
    state.read.mockResolvedValue(null);
  });
  vi.mocked(requestNativeSquirrelInstall).mockImplementation(async (input) => {
    await input.recordNativeCommit();
  });
  const a = (await createLiveInstalledUpdateCoordinator())!;
  expect((await a.driver.readStatus()).candidate).toBeDefined();
  expect(state.prepare).not.toHaveBeenCalled();
  await a.driver.requestUpdate(approval.candidateDigest as string);
  expect(state.prepare).toHaveBeenCalledTimes(1);
  const bInstance = await finish(first, 101);
  const b = (await createLiveInstalledUpdateCoordinator())!;
  await fs.mkdir(path.join(root, "provision.lock"), { mode: 0o700 });
  await expect(b.resumeIfPending()).rejects.toThrow("active");
  expect(await fs.readdir(transaction)).toContain("hold.json");
  await fs.rmdir(path.join(root, "provision.lock"));
  await b.resumeIfPending();
  await b.resumeIfPending();
  b.onServerConnected?.();
  expect(await fs.readdir(transaction)).toEqual([]);
  await vi.waitFor(() => expect(state.legacyBatch).toHaveBeenCalledTimes(1));
  expect(state.resume).not.toHaveBeenCalled();
  const oldToken = approval.candidateDigest as string;
  approval.capability = {
    schemaVersion: 1,
    token: "f".repeat(32),
    oldRevision: first.nextRevision,
    nextRevision: "e".repeat(40),
    nextVersion: "1.2.0",
    original: bInstance,
  };
  await approvedArchive();
  const next = approval.capability as ExactDaemonUpdate;
  const zip = path.join(root, "candidates", next.token, "candidate.zip");
  // Give the second offer a distinct digest, then reject stale/tampered inputs.
  const bytes = Buffer.from("second-verified-archive");
  approval.candidateDigest = createHash("sha256").update(bytes).digest("hex");
  approval.zipSha512 = createHash("sha512").update(bytes).digest("hex");
  await approve();
  expect((await b.driver.readStatus()).candidate).toBeUndefined();
  await expect(b.driver.requestUpdate(oldToken)).rejects.toThrow("no longer");
  expect(state.prepare).toHaveBeenCalledTimes(1);
  await fs.writeFile(zip, bytes, { mode: 0o600 });
  state.read.mockResolvedValue({ ...bInstance, pid: 999 });
  expect((await b.driver.readStatus()).candidate).toBeUndefined();
  state.read.mockResolvedValue(bInstance);
  expect((await b.driver.readStatus()).candidate?.token).toBe(approval.candidateDigest);
  expect(state.prepare).toHaveBeenCalledTimes(1);
  state.retention.mockClear();
  state.candidates.mockClear();
  await b.driver.requestUpdate(approval.candidateDigest as string);
  expect(state.retention).not.toHaveBeenCalled();
  expect(state.prepare).toHaveBeenCalledTimes(2);
  await finish(next, 102);
  const eligibility = {
    schemaVersion: 1,
    current: { token: next.token },
    retired: { token: first.token },
  };
  const stale = { ...eligibility, retired: { token: "c".repeat(32) } };
  state.candidates.mockResolvedValue([stale, eligibility]);
  // Prove the callback for each extract targets that archive, even when one is unsafe.
  state.retire.mockImplementation(async ({ revalidate }) => {
    await revalidate();
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  state.retention.mockRejectedValueOnce(Error("stale proof")).mockResolvedValue(eligibility);
  state.retireArchive.mockClear();
  state.retireOlderByVersion.mockClear();
  const older = { currentToken: next.token, afterToken: first.token };
  state.legacyBatch
    .mockReset()
    .mockResolvedValue(null)
    .mockResolvedValueOnce({ more: true, cursor: older });
  const c = (await createLiveInstalledUpdateCoordinator())!;
  await c.resumeIfPending();
  await c.resumeIfPending();
  expect(state.retireOlderByVersion).not.toHaveBeenCalled();
  c.onServerConnected?.();
  c.onServerConnected?.();
  expect((await c.driver.readStatus()).candidate).toBeUndefined();
  await vi.waitFor(() => expect(state.retention).toHaveBeenCalledTimes(2));
  expect(state.retire).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(state.retireArchive).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(state.retireOlderByVersion).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(state.legacyBatch).toHaveBeenCalledTimes(2));
  expect(state.legacyBatch).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ runningRevision: next.nextRevision, requireCompletion: true }),
    null,
  );
  expect(state.legacyBatch).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ runningRevision: next.nextRevision, requireCompletion: true }),
    older,
  );
  expect(state.retireArchive).toHaveBeenCalledWith(
    expect.objectContaining({
      runningRevision: next.nextRevision,
      requireCompletion: true,
      connectionOnly: false,
    }),
    undefined,
    { legacyPredecessorOnly: true },
  );
  expect(state.retireArchive).toHaveBeenLastCalledWith(
    expect.objectContaining({
      runningRevision: next.nextRevision,
      requireCompletion: true,
      connectionOnly: false,
    }),
  );
  expect(state.retireArchive.mock.invocationCallOrder[0]).toBeGreaterThan(
    state.retire.mock.invocationCallOrder[1]!,
  );
  expect(warn).toHaveBeenCalledWith("Installed update scratch extract retained", expect.any(Error));
  warn.mockRestore();
  expect(state.retire).toHaveBeenCalledWith({
    updaterRoot: root,
    eligibility: stale,
    revalidate: expect.any(Function),
  });
  expect(state.retire).toHaveBeenCalledWith({
    updaterRoot: root,
    eligibility,
    revalidate: expect.any(Function),
  });
  expect(state.retention).toHaveBeenCalledWith(
    expect.objectContaining({
      runningRevision: next.nextRevision,
      requireCompletion: true,
      connectionOnly: false,
    }),
    first.token,
  );
  await c.driver.readStatus();
  expect(state.retention).toHaveBeenCalledTimes(2);
  expect((await fs.readdir(path.join(root, "completed-daemon-updates-v1"))).sort()).toEqual(
    [first.token, next.token].sort(),
  );
  expect(await fs.readdir(transaction)).toEqual([]);
  expect(state.prepare).toHaveBeenCalledTimes(2);

  state.candidates.mockResolvedValue([]);
  const relaunched = (await createLiveInstalledUpdateCoordinator())!;
  await relaunched.resumeIfPending();
  await relaunched.resumeIfPending();
  relaunched.onServerConnected?.();
  await vi.waitFor(() => expect(state.candidates).toHaveBeenCalledTimes(2)); // first startup and one quiet relaunch
  expect(state.retention).toHaveBeenCalledTimes(2); // no speculative extraction on relaunch
});

async function completedStartupFixture(archived: boolean) {
  await approvedArchive();
  await createInstalledUpdateCoordinator();
  const c = approval.capability as ExactDaemonUpdate;
  const root = path.join(state.home, ".paseo-installed"),
    active = path.join(root, "daemon-update-v1");
  const current = { ...c.original, pid: 101, startedAt: "completed", version: c.nextVersion };
  const registered = ({ uid: _uid, ...fields }: ExactDaemonUpdate["original"]) => ({
    schemaVersion: 1,
    approved: true,
    ...fields,
  });
  const receipt = { schemaVersion: 1, token: c.token, revision: c.nextRevision, instance: current };
  const records = {
    "approval.json": { schemaVersion: 1, candidateDigest: approval.candidateDigest, capability: c },
    "hold.json": c,
    "stopped.json": { schemaVersion: 1, token: c.token, original: c.original },
    "native-commit.json": { schemaVersion: 1, token: c.token, revision: c.nextRevision },
    "receipt.json": receipt,
    "registration-preimage.json": registered(c.original),
  };
  for (const [name, value] of Object.entries(records))
    await fs.writeFile(path.join(active, name), JSON.stringify(value), { mode: 0o600 });
  await fs.writeFile(path.join(root, "daemon.json"), JSON.stringify(registered(current)), {
    mode: 0o600,
  });
  state.version = c.nextVersion;
  await fs.writeFile(
    path.join(state.appPath, "package.json"),
    JSON.stringify({
      paseoDistribution: { sourceRevision: c.nextRevision, updatePolicy: "local-only" },
    }),
  );
  state.read.mockResolvedValue(current);
  if (archived) await (await createLiveInstalledUpdateCoordinator())!.driver.readStatus();
  return {
    root,
    active,
    c,
    current,
    receipt,
    registered,
    receiptPath: path.join(
      archived ? path.join(root, "completed-daemon-updates-v1", c.token) : active,
      "receipt.json",
    ),
  };
}

it("finalizes an ordinary launch without scheduling history work on startup or reconnect", async () => {
  const f = await completedStartupFixture(false);
  const coordinator = (await createLiveInstalledUpdateCoordinator())!;
  await coordinator.resumeIfPending();
  coordinator.onServerConnected?.();
  coordinator.onServerConnected?.();
  await coordinator.driver.readStatus();
  expect(await fs.readFile(path.join(f.root, "applied-handoff-v1.json"), "utf8")).toBe(
    JSON.stringify(f.receipt),
  );
  expect(await fs.readdir(f.active)).toEqual([]);
  expect(state.retireBackups).not.toHaveBeenCalled();
  expect(state.candidates).not.toHaveBeenCalled();
  expect(state.legacyBatch).not.toHaveBeenCalled();
  expect(state.retireArchive).not.toHaveBeenCalled();
  expect(state.retireOlderByVersion).not.toHaveBeenCalled();
});

it("finalizes the exact first startup receipt and queues retention without status polling", async () => {
  state.cleanupHistory = true;
  const f = await completedStartupFixture(false);
  const paths = maintenancePaths(state.home, f.c.token);
  await fs.mkdir(paths.installed, { recursive: true });
  await fs.mkdir(paths.backup);
  await fs.writeFile(path.join(paths.backup, "fixture-old-app"), "previous payload");
  const oldBundle = {
    revision: f.c.oldRevision,
    version: f.c.original.version,
    digest: "4".repeat(64),
    asarSha256: "5".repeat(64),
  };
  state.retireBackups.mockImplementationOnce(async ({ userHome }) => {
    // Supply the platform boundary only: assert against the real finalized
    // handoff, then execute the portable retirement primitive on a fixture app.
    const assertCurrent = async () => {
      const finalized = await readFinalizedInstalledHandoff(userHome);
      expect(finalized.receipt).toEqual(f.receipt);
    };
    await assertCurrent();
    const snapshot = { bytes: "{}", dev: 1, ino: 1 };
    const plan = installedMaintenancePlanSchema.parse({
      schemaVersion: 1,
      purpose: "installed-maintenance",
      previous: { token: "e".repeat(32), files: {} },
      registration: snapshot,
      previousOffer: snapshot,
      originalWorkerPid: 101,
      installed: oldBundle,
      candidate: {
        ...oldBundle,
        revision: f.c.nextRevision,
        version: f.c.nextVersion,
      },
      approval,
    });
    const journal = path.join(paths.control, "journal");
    await fs.mkdir(journal, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(paths.control, "approved-plan.json"), JSON.stringify(plan), {
      mode: 0o600,
    });
    const digest = maintenancePlanDigest(plan);
    for (const [index, phase] of maintenancePhases.entries())
      await fs.writeFile(
        path.join(journal, `${String(index).padStart(2, "0")}-${phase}.json`),
        JSON.stringify({ schemaVersion: 1, digest, phase }),
        { mode: 0o600 },
      );
    expect(
      await retireReleasedMaintenanceBackup(
        userHome,
        {
          ...f.c,
          candidateDigest: approval.candidateDigest as string,
        },
        assertCurrent,
        {
          verifyBundle: async () => oldBundle,
          inUse: async () => false,
        },
      ),
    ).toBe("retired");
  });
  const coordinator = (await createLiveInstalledUpdateCoordinator())!;
  const applied = path.join(f.root, "applied-handoff-v1.json");
  expect(existsSync(applied)).toBe(false);
  expect(state.candidates).not.toHaveBeenCalled();

  await coordinator.resumeIfPending();
  expect(await fs.readFile(applied, "utf8")).toBe(JSON.stringify(f.receipt));
  expect(await fs.readdir(f.active)).toEqual([]);
  await vi.waitFor(() => expect(state.legacyBatch).toHaveBeenCalled());
  expect(state.warn.mock.calls.map((args) => args.map(String))).toEqual([]);
  expect(state.legacyBatch).toHaveBeenCalledTimes(1);
  expect(existsSync(paths.backup)).toBe(false);
  expect(existsSync(paths.installed)).toBe(true);
  expect(
    existsSync(
      path.join(
        path.dirname(paths.installed),
        `.Paseo-retiring-previous-${f.c.token}`,
        "claim.json",
      ),
    ),
  ).toBe(true);
  expect(state.retireBackups).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      runningRevision: f.c.nextRevision,
      connectionOnly: false,
    }),
    expect.any(Function),
  );
  expect(state.candidates).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      runningRevision: f.c.nextRevision,
      connectionOnly: false,
    }),
    expect.any(Function),
  );
  // Portable maintenance evidence was enrolled only by the app-retirement
  // fixture boundary, not by a genuine native maintenance transaction.
  await fs.rm(paths.control, { recursive: true });
  await coordinator.resumeIfPending();
  expect(state.candidates).toHaveBeenCalledTimes(1);
});

it("re-reads the exact receipt produced by stopped handoff recovery before queuing retention", async () => {
  state.cleanupHistory = true;
  const f = await completedStartupFixture(false);
  await fs.unlink(f.receiptPath);
  state.resume.mockImplementationOnce(async () => {
    expect(state.retireBackups).not.toHaveBeenCalled();
    await fs.writeFile(f.receiptPath, JSON.stringify(f.receipt), { mode: 0o600 });
  });
  await (await createLiveInstalledUpdateCoordinator())!.resumeIfPending();
  expect(state.resume).toHaveBeenCalledTimes(1);
  expect(await fs.readFile(path.join(f.root, "applied-handoff-v1.json"), "utf8")).toBe(
    JSON.stringify(f.receipt),
  );
  await vi.waitFor(() => expect(state.legacyBatch).toHaveBeenCalledTimes(1));
  expect(state.retireBackups).toHaveBeenCalledTimes(1);
});

it("keeps the pending receipt and never starts retention when exact finalization fails", async () => {
  state.cleanupHistory = true;
  const f = await completedStartupFixture(false);
  await fs.writeFile(
    path.join(f.root, "daemon.json"),
    JSON.stringify(f.registered({ ...f.current, startedAt: "different registration" })),
    { mode: 0o600 },
  );
  const coordinator = (await createLiveInstalledUpdateCoordinator())!;
  await expect(coordinator.resumeIfPending()).rejects.toThrow("live registration");
  expect(await fs.readFile(f.receiptPath, "utf8")).toBe(JSON.stringify(f.receipt));
  expect(existsSync(path.join(f.root, "applied-handoff-v1.json"))).toBe(false);
  expect(state.candidates).not.toHaveBeenCalled();
  expect(state.retireBackups).not.toHaveBeenCalled();

  await fs.writeFile(path.join(f.root, "daemon.json"), JSON.stringify(f.registered(f.current)));
  await coordinator.resumeIfPending();
  await vi.waitFor(() => expect(state.legacyBatch).toHaveBeenCalledTimes(1));
});

it("official cold startup sends a verified offline native handoff through finalization before retention", async () => {
  state.cleanupHistory = true;
  const f = await completedStartupFixture(false);
  const dir = path.join(state.home, "Documents", "Paseo");
  await fs.mkdir(dir, { recursive: true });
  await fs.rename(path.join(state.home, "Neko Agent.app"), path.join(dir, "Neko Agent.app"));
  state.appPath = path.join(dir, "Neko Agent.app", "Contents", "Resources", "app.asar");
  state.read.mockResolvedValue(null);
  const binding = { token: f.c.token, planDigest: "d".repeat(64) };
  state.resolveOffline.mockImplementationOnce(async (input, token, ports) => {
    expect(token).toBe(f.c.token);
    expect(input.connectionOnly).toBe(false);
    expect(await input.readLive()).toBeNull();
    await ports.assertRecoverySafe();
    return { ...input, startupReceiptOnly: true, releasedOfflineRecovery: binding };
  });
  state.finalizeOffline.mockResolvedValueOnce(true);
  const coordinator = (await createLiveInstalledUpdateCoordinator())!;
  await coordinator.resumeIfPending();
  expect(state.finalizeOffline).toHaveBeenCalledWith(
    expect.objectContaining({
      releasedOfflineRecovery: binding,
    }),
    expect.objectContaining({ assertRecoverySafe: expect.any(Function) }),
  );
  expect(state.verifyOfflineTerminals).toHaveBeenCalledWith(f.c.original.home);
  expect(state.verifyOfflinePort).toHaveBeenCalledWith(f.c.original.listen);
  expect(state.resume).not.toHaveBeenCalled();
  expect(state.retireBackups).not.toHaveBeenCalled();
});

it("does not start historical cleanup until the installed update's ZIP exists", async () => {
  state.cleanupHistory = true;
  const f = await completedStartupFixture(false);
  const zip = path.join(f.root, "candidates", f.c.token, "candidate.zip");
  const contents = await fs.readFile(zip);
  await fs.unlink(zip);
  const coordinator = (await createLiveInstalledUpdateCoordinator())!;
  await coordinator.resumeIfPending();
  await vi.waitFor(() =>
    expect(state.info).toHaveBeenCalledWith(
      "Installed update cleanup waiting for the current archive",
      { version: f.c.nextVersion },
    ),
  );
  expect(state.retireBackups).not.toHaveBeenCalled();
  expect(state.candidates).not.toHaveBeenCalled();
  await fs.writeFile(zip, contents, { mode: 0o600 });
  await vi.waitFor(() => expect(state.retireBackups).toHaveBeenCalledTimes(1), { timeout: 3000 });
  coordinator.onServerConnected?.();
  expect(state.retireBackups).toHaveBeenCalledTimes(1);
});

it("logs failed scratch discovery and retries once without another startup check", async () => {
  state.cleanupHistory = true;
  await completedStartupFixture(false);
  state.candidates.mockRejectedValueOnce(Error("disposable fixture discovery failed"));
  const coordinator = (await createLiveInstalledUpdateCoordinator())!;
  await coordinator.resumeIfPending();
  await vi.waitFor(() =>
    expect(state.warn).toHaveBeenCalledWith(
      "Installed update scratch retirement skipped",
      expect.objectContaining({
        message: "disposable fixture discovery failed",
      }),
    ),
  );
  expect(state.retireBackups.mock.invocationCallOrder[0]).toBeLessThan(
    state.candidates.mock.invocationCallOrder[0]!,
  );
  await vi.waitFor(() => expect(state.legacyBatch).toHaveBeenCalledTimes(2), {
    timeout: 3000,
  });
  await coordinator.resumeIfPending();
  expect(state.candidates).toHaveBeenCalledTimes(2);
});

it.each([
  [false, "stopped"],
  [false, "restarted"],
  [true, "stopped"],
  [true, "restarted"],
] as const)(
  "normal connection startup permits %s history with daemon %s but denies actionable authority",
  async (archived, kind) => {
    const f = await completedStartupFixture(archived);
    const prior = await fs.readFile(f.receiptPath, "utf8");
    const replacement = { ...f.current, pid: 999, startedAt: "ordinary restart" };
    state.read.mockResolvedValue(kind === "stopped" ? null : replacement);
    await fs.writeFile(
      path.join(f.root, "daemon.json"),
      JSON.stringify(f.registered(kind === "stopped" ? f.current : replacement)),
      { mode: 0o600 },
    );
    const coordinator = (await createLiveInstalledUpdateCoordinator())!;
    await expect(coordinator.resumeIfPending()).resolves.toBeUndefined();
    expect(state.resume).not.toHaveBeenCalled();
    expect(await fs.readFile(f.receiptPath, "utf8")).toBe(prior);
    approval.capability = {
      schemaVersion: 1,
      token: "f".repeat(32),
      oldRevision: f.c.nextRevision,
      nextRevision: "e".repeat(40),
      nextVersion: "1.2.0",
      original: kind === "stopped" ? f.current : replacement,
    };
    await approvedArchive();
    state.read.mockResolvedValue(kind === "stopped" ? null : replacement);
    await expect(
      (await createLiveInstalledUpdateCoordinator())!.resumeIfPending(),
    ).resolves.toBeUndefined();
    expect(state.resume).not.toHaveBeenCalled();
    expect((await coordinator.driver.readStatus()).candidate).toBeUndefined();
    await expect(
      coordinator.driver.requestUpdate(approval.candidateDigest as string),
    ).rejects.toThrow();
    expect(state.prepare).not.toHaveBeenCalled();
    expect(await fs.readFile(f.receiptPath, "utf8")).toBe(prior);
  },
);

it.each(["dev", "ino"] as const)(
  "handles archived update %s changes without granting write authority",
  async (field) => {
    const f = await completedStartupFixture(true);
    expect(state.retireOlderByVersion).not.toHaveBeenCalled();
    const proof = path.join(path.dirname(f.receiptPath), "finalization-v1.json");
    const archived = JSON.parse(await fs.readFile(proof, "utf8"));
    delete archived.volumeUuid; // old releases had only the transient device identity
    archived.archiveParent[field] += 1;
    const prior = JSON.stringify(archived);
    await fs.writeFile(proof, prior);
    state.candidates.mockClear();
    state.read.mockResolvedValue(null);
    const coordinator = (await createLiveInstalledUpdateCoordinator())!;
    if (field === "dev") await expect(coordinator.resumeIfPending()).resolves.toBeUndefined();
    else
      await expect(coordinator.resumeIfPending()).rejects.toThrow(
        "Finalization directory identity changed",
      );
    expect(state.resume).not.toHaveBeenCalled();
    expect(state.candidates).not.toHaveBeenCalled();
    expect(await fs.readFile(proof, "utf8")).toBe(prior);
    await expect(readFinalizedInstalledHandoff(state.home)).rejects.toThrow();
  },
);

it("verifies an intact UUID-bound archive after remount without rewriting it", async () => {
  const f = await completedStartupFixture(true);
  const proof = path.join(path.dirname(f.receiptPath), "finalization-v1.json");
  const archived = JSON.parse(await fs.readFile(proof, "utf8"));
  const volumeUuid = "82ca9a5d-d76d-4052-ae64-6457a5220e34";
  const actualDev = archived.archiveParent.dev;
  const formerDev = actualDev + 1;
  const simulateOldDevice = (value: unknown): unknown => {
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        key === "dev" && item === actualDev ? formerDev : simulateOldDevice(item),
      ]),
    );
  };
  const previous = { ...(simulateOldDevice(archived) as object), volumeUuid };
  const prior = JSON.stringify(previous);
  await fs.writeFile(proof, prior);
  const mount = vi
    .spyOn(mountedArchive, "readInstalledArchiveVolume")
    .mockResolvedValue(volumeUuid);
  try {
    await expect(readFinalizedInstalledHandoff(state.home)).resolves.toMatchObject({
      receipt: f.receipt,
    });
    expect(await fs.readFile(proof, "utf8")).toBe(prior);
    mount.mockResolvedValue("f382793e-38f1-4d7f-9658-b807d477ca48");
    await expect(readFinalizedInstalledHandoff(state.home)).rejects.toMatchObject({
      code: "PASEO_ARCHIVED_UPDATE_DEVICE_CHANGED",
    });
    expect(await fs.readFile(proof, "utf8")).toBe(prior);
  } finally {
    mount.mockRestore();
  }
});

it.each(["unknown", "incomplete", "foreign", "intent"])(
  "connection startup blocks %s update state",
  async (kind) => {
    const f = await completedStartupFixture(false);
    if (kind === "unknown")
      await fs.writeFile(path.join(f.active, "unknown.json"), "{}", { mode: 0o600 });
    if (kind === "incomplete") await fs.rm(path.join(f.active, "stopped.json"));
    if (kind === "foreign") state.read.mockResolvedValue({ ...f.current, serverId: "foreign" });
    if (kind === "intent")
      await fs.writeFile(path.join(f.root, "installed-finalization-v1.json"), "{}", {
        mode: 0o600,
      });
    await expect(
      (await createLiveInstalledUpdateCoordinator())!.resumeIfPending(),
    ).rejects.toThrow();
    expect(state.resume).not.toHaveBeenCalled();
    expect(await fs.readFile(f.receiptPath, "utf8")).toBe(JSON.stringify(f.receipt));
  },
);

it("retries an explicitly vetoed runtime on one press and commits once after it settles", async () => {
  await approvedArchive();
  state.prepare.mockReset();
  vi.mocked(requestNativeSquirrelInstall).mockReset().mockResolvedValue(undefined);
  state.prepare
    .mockRejectedValueOnce(new PrecommitUpdateRejected(new UpdateRuntimeBusy()))
    .mockResolvedValueOnce(undefined);
  const coordinator = (await createInstalledUpdateCoordinator({
    maxQueueMs: 900,
    queueProbeMs: 120,
  }))!;
  const applying = coordinator.driver.requestUpdate(approval.candidateDigest as string);
  await vi.waitFor(async () =>
    expect(await coordinator.driver.readStatus()).toMatchObject({
      phase: "waiting",
      waitingFor: "runtime_busy",
    }),
  );
  expect(requestNativeSquirrelInstall).not.toHaveBeenCalled();
  await applying;
  expect(state.prepare).toHaveBeenCalledTimes(2);
  expect(requestNativeSquirrelInstall).toHaveBeenCalledTimes(1);
  expect(await coordinator.driver.cancelQueuedUpdate?.()).toBe(false);
});

it.each(["cancel", "new approval", "new daemon", "budget"] as const)(
  "does not auto-apply after queued %s",
  async (stateChange) => {
    await approvedArchive();
    state.prepare
      .mockReset()
      .mockRejectedValue(new PrecommitUpdateRejected(new UpdateRuntimeBusy()));
    vi.mocked(requestNativeSquirrelInstall).mockReset();
    const coordinator = (await createInstalledUpdateCoordinator({
      maxQueueMs: stateChange === "budget" ? 100 : 1800,
      queueProbeMs: 500,
    }))!;
    const pending = coordinator.driver.requestUpdate(approval.candidateDigest as string);
    const handled = pending.catch((error: unknown) => error);
    await vi.waitFor(async () =>
      expect((await coordinator.driver.readStatus()).phase).toBe("waiting"),
    );
    if (stateChange === "cancel") {
      expect(await coordinator.driver.cancelQueuedUpdate?.()).toBe(true);
      expect(await pending).toEqual({ status: "canceled" });
      expect((await coordinator.driver.readStatus()).candidate?.token).toBe(
        approval.candidateDigest,
      );
    } else if (stateChange === "budget") {
      expect(await handled).toBeInstanceOf(PrecommitUpdateRejected);
      expect(await coordinator.driver.readStatus()).toMatchObject({
        phase: "idle",
        failure: { code: "blocked", retryable: true, reason: "runtime_busy" },
      });
    } else {
      if (stateChange === "new approval") {
        approval.candidateDigest = "f".repeat(64);
        await approve();
      } else {
        const original = (approval.capability as ExactDaemonUpdate).original;
        state.read.mockResolvedValue({ ...original, pid: original.pid + 1 });
      }
      expect(await pending).toEqual({ status: "superseded" });
      expect((await coordinator.driver.readStatus()).candidate).toBeUndefined();
    }
    expect(state.prepare).toHaveBeenCalledTimes(1);
    expect(requestNativeSquirrelInstall).not.toHaveBeenCalled();
  },
);

it.each([
  "codex_background_command",
  "foreground_turn",
  "approval_pending",
  "not-a-known-reason",
] as const)("parses only a recognized reason from the exact owned mailbox (%s)", async (reason) => {
  await approvedArchive();
  const generation = "11111111-1111-4111-8111-111111111111";
  const root = path.join(state.home, ".paseo-installed", "update-control");
  const requests = path.join(root, generation, "requests");
  const responses = path.join(root, generation, "responses");
  const original = (approval.capability as ExactDaemonUpdate).original;
  state.read.mockResolvedValue(original);
  await fs.mkdir(root, { mode: 0o700 });
  await fs.mkdir(path.join(root, generation), { mode: 0o700 });
  await fs.mkdir(requests, { mode: 0o700 });
  await fs.mkdir(responses, { mode: 0o700 });
  await fs.writeFile(
    path.join(root, "descriptor.json"),
    JSON.stringify({
      version: 1,
      generation,
      daemonIdentity: "owned",
      serverId: original.serverId,
      instance: { uid: original.uid, pid: original.pid, startedAt: original.startedAt },
      capabilities: { daemonCommit: true },
    }),
    { mode: 0o600 },
  );
  state.prepare.mockReset().mockImplementation(async (host) => {
    try {
      await host.verifyAdmission();
    } catch (error) {
      throw new PrecommitUpdateRejected(error);
    }
  });
  const coordinator = (await createInstalledUpdateCoordinator({ queueProbeMs: 5_000 }))!;
  const applying = coordinator.driver.requestUpdate(approval.candidateDigest as string);
  // Capture rejection immediately, but assert it below on the correct branch.
  void applying.catch(() => {});
  const name = await vi.waitFor(async () => {
    const entries = await fs.readdir(requests);
    expect(entries).toHaveLength(1);
    return entries[0]!;
  });
  const request = JSON.parse(await fs.readFile(path.join(requests, name), "utf8"));
  expect(request).toMatchObject({
    operation: "prepare",
    binding: { daemonIdentity: "owned", candidateDigest: approval.candidateDigest },
  });
  await fs.writeFile(
    path.join(responses, name),
    JSON.stringify({
      version: 1,
      id: request.id,
      ok: false,
      error: { code: "update_blocked", reason, message: "PRIVATE NATIVE ARGUMENTS" },
    }),
    { mode: 0o600 },
  );
  if (reason === "not-a-known-reason") {
    await expect(applying).rejects.toThrow("preparation");
    expect(await coordinator.driver.readStatus()).toMatchObject({
      phase: "idle",
      failure: { code: "blocked", retryable: true },
    });
    expect((await coordinator.driver.readStatus()).failure?.reason).toBeUndefined();
  } else {
    const status = await vi.waitFor(async () => {
      const current = await coordinator.driver.readStatus();
      expect(current).toMatchObject({ phase: "waiting", waitingFor: reason });
      return current;
    });
    expect(JSON.stringify(status)).not.toContain("PRIVATE NATIVE ARGUMENTS");
    expect(await coordinator.driver.cancelQueuedUpdate?.()).toBe(true);
    await expect(applying).resolves.toEqual({ status: "canceled" });
  }
  expect(await fs.readdir(requests)).toEqual([name]);
});
