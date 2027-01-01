// Only fixed artifact paths inside the private installed updater. Install
// history is not an inventory: failed and superseded builds were never in it.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";

import { physicalAsarMetadataBytes } from "./physical-asar-metadata.js";

const exec = promisify(execFile);
// Deletion must see archives as ordinary files, not virtual Electron directories.
const { lstat, open, readFile, readdir, realpath, rm } = process.versions.electron
  ? (createRequire(__filename)("original-fs") as typeof import("node:fs")).promises
  : nodeFs;
const tokenPattern = /^[a-f0-9]{32}$/;
const slotPattern = /^(\d+\.\d+\.\d+)--([a-f0-9]{32})$/;
const releasePattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function strictlyOlder(version: string, installed: string) {
  const a = releasePattern.exec(version);
  const b = releasePattern.exec(installed);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    const x = BigInt(a[i]!);
    const y = BigInt(b[i]!);
    if (x !== y) return x < y;
  }
  return false;
}

async function stat(target: string) {
  try {
    return await lstat(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function readPlistIdentity(bytes: Buffer) {
  return new Promise<{ version: string; build: string | null } | null>((resolve, reject) => {
    const child = execFile(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", "-"],
      { timeout: 5000, maxBuffer: 128 * 1024 },
      (error, stdout) => {
        if (error) return reject(error);
        let plist;
        try {
          plist = JSON.parse(stdout);
        } catch (parseError) {
          return reject(parseError);
        }
        resolve(
          plist.CFBundleIdentifier === "sh.paseo.local" &&
            typeof plist.CFBundleShortVersionString === "string"
            ? {
                version: plist.CFBundleShortVersionString,
                build: typeof plist.CFBundleVersion === "string" ? plist.CFBundleVersion : null,
              }
            : null,
        );
      },
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(bytes);
  });
}

// Archives predating the bundle migration still need the same retirement proofs.
async function archivedApp(target: string) {
  const { stdout } = await exec("/usr/bin/unzip", ["-Z1", target, "*/Contents/Info.plist"], {
    timeout: 5000,
    maxBuffer: 128 * 1024,
  });
  const roots = stdout
    .split("\n")
    .filter((line) => /^(Neko Agent|Paseo)\.app\/Contents\/Info\.plist$/.test(line));
  if (roots.length !== 1) throw Error("Ambiguous archive identity");
  return roots[0]!.split("/")[0]!;
}

export async function readInstalledArtifactIdentity(target: string) {
  if (target.endsWith(".zip")) {
    const { stdout } = await exec(
      "/usr/bin/unzip",
      ["-p", target, (await archivedApp(target)) + "/Contents/Info.plist"],
      { encoding: "buffer", timeout: 5000, maxBuffer: 128 * 1024 },
    );
    return readPlistIdentity(stdout);
  }
  const plist = path.join(target, "Contents", "Info.plist");
  const info = await stat(plist);
  if (!info?.isFile() || info.size > 128n * 1024n || (await realpath(plist)) !== plist) return null;
  return readPlistIdentity(await readFile(plist));
}

export async function readInstalledArtifactVersion(target: string) {
  return (await readInstalledArtifactIdentity(target))?.version ?? null;
}

const managedBuild = /^\d{8}\.\d{1,6}\.\d{1,6}$/;
export function isEarlierManagedBuild(candidate: string | null, installed: string | null) {
  if (!candidate || !installed || !managedBuild.test(candidate) || !managedBuild.test(installed))
    return false;
  const old = candidate.split(".").map(Number);
  const current = installed.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (old[i] !== current[i]) return old[i]! < current[i]!;
  return false;
}

function same(a: BigIntStats, b: BigIntStats | null) {
  return b !== null && a.ino === b.ino && a.dev === b.dev && a.ctimeNs === b.ctimeNs;
}

// Recover only the exact shape left by the previous Electron rm: no executable,
// metadata, user data, or arbitrary siblings. The embedded package proves which
// generation this private updater payload was, even after Info.plist was removed.
async function readAsarOnlyRemnant(
  target: string,
  directory: (path: string) => Promise<BigIntStats | null>,
) {
  if ((await readdir(target)).join() !== "Contents") return null;
  const contents = path.join(target, "Contents");
  const contentsInfo = await directory(contents);
  if (!contentsInfo || (await readdir(contents)).join() !== "Resources") return null;
  const resources = path.join(contents, "Resources");
  const owner = await directory(resources);
  if (!owner) return null;
  const names = (await readdir(resources)).sort();
  if (names.join() !== "app.asar,default_app.asar" && names.join() !== "app.asar") return null;
  const archive = path.join(resources, "app.asar");
  const snapshots = await Promise.all(
    names.map(async (name) => {
      const file = path.join(resources, name);
      const info = await stat(file);
      return info?.isFile() &&
        info.nlink === 1n &&
        info.uid === owner.uid &&
        info.dev === owner.dev &&
        (info.mode & 0o022n) === 0n
        ? { file, info }
        : null;
    }),
  );
  if (snapshots.some((snapshot) => snapshot === null)) return null;
  const handle = await open(archive, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat({ bigint: true });
    if (!same(snapshots[0]!.info, info) || info.size > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    const value = JSON.parse(
      (await physicalAsarMetadataBytes(handle, Number(info.size))).toString("utf8"),
    );
    if (value?.name !== "@getpaseo/desktop" || typeof value.version !== "string") return null;
    return {
      version: value.version as string,
      async unchanged() {
        if (
          !same(contentsInfo, await directory(contents)) ||
          !same(owner, await directory(resources))
        )
          return false;
        return (
          await Promise.all(
            snapshots.map(async (snapshot) => same(snapshot!.info, await stat(snapshot!.file))),
          )
        ).every(Boolean);
      },
    };
  } finally {
    await handle.close();
  }
}

interface CandidateScope {
  root: string;
  owner: BigIntStats;
  directory(target: string): Promise<BigIntStats | null>;
}
async function eligiblePayload(
  { owner, directory }: CandidateScope,
  target: string,
  payload: BigIntStats | null,
  zip: boolean,
): Promise<boolean> {
  return (
    !!payload &&
    (zip ? payload.isFile() && payload.nlink === 1n : !!(await directory(target))) &&
    payload.uid === owner.uid &&
    payload.dev === owner.dev &&
    (payload.mode & 0o022n) === 0n
  );
}

function boundReleasedPlan(
  plan: {
    approval?: {
      candidateDigest?: string;
      capability?: { token?: string; nextRevision?: string };
    };
    candidate?: { revision?: string; version?: string; asarSha256?: string };
  },
  receipt: { schemaVersion?: number; phase?: string; digest?: string },
  approved: Buffer,
  token: string,
  version: string,
) {
  return (
    receipt.schemaVersion === 1 &&
    receipt.phase === "released" &&
    createHash("sha256").update(approved).digest("hex") === receipt.digest &&
    plan.approval?.capability?.token === token &&
    plan.approval.capability.nextRevision === plan.candidate?.revision &&
    /^[a-f0-9]{40}$/.test(plan.candidate?.revision ?? "") &&
    plan.candidate?.version === version &&
    /^[a-f0-9]{64}$/.test(plan.candidate?.asarSha256 ?? "")
  );
}
async function completedCandidate(
  { root, owner, directory }: CandidateScope,
  parent: string,
  version: string,
) {
  const token = path.basename(parent);
  if (!tokenPattern.test(token)) return null;
  const transactions = path.join(root, "maintenance-transactions-v1");
  const control = path.join(transactions, token);
  const journal = path.join(control, "journal");
  if (
    !(await directory(transactions)) ||
    !(await directory(control)) ||
    !(await directory(journal))
  )
    return null;
  const files = [path.join(control, "approved-plan.json"), path.join(journal, "11-released.json")];
  const entries = await Promise.all(
    files.map(async (file) => {
      const info = await stat(file);
      if (
        !info?.isFile() ||
        info.uid !== owner.uid ||
        info.dev !== owner.dev ||
        info.nlink !== 1n ||
        (info.mode & 0o077n) !== 0n ||
        info.size > 131072n ||
        (await realpath(file)) !== file
      )
        return null;
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (!same(info, await handle.stat({ bigint: true }))) return null;
        return { file, info, bytes: await handle.readFile() };
      } finally {
        await handle.close();
      }
    }),
  );
  const [approved, released] = entries;
  if (!approved || !released) return null;
  const plan = JSON.parse(approved.bytes.toString("utf8"));
  const receipt = JSON.parse(released.bytes.toString("utf8"));
  if (!boundReleasedPlan(plan, receipt, approved.bytes, token, version)) return null;
  if (await stat(path.join(root, "offline-rollbacks-v1", token))) return null;
  return {
    entries: [approved, released],
    token,
    digest: plan.candidate.asarSha256 as string,
    zipDigest: plan.approval.candidateDigest as unknown,
  };
}

async function digestZipAsar(target: string) {
  const child = spawn(
    "/usr/bin/unzip",
    ["-p", target, (await archivedApp(target)) + "/Contents/Resources/app.asar"],
    {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 30_000,
      killSignal: "SIGKILL",
    },
  );
  const finished = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  const hash = createHash("sha256");
  for await (const bytes of child.stdout) hash.update(bytes);
  return (await finished) ? hash.digest("hex") : null;
}

async function proveOlderCandidate(
  scope: CandidateScope,
  parent: string,
  target: string,
  version: string,
  installed: string,
) {
  const info = await readInstalledArtifactIdentity(target);
  if (info?.version !== version || !isEarlierManagedBuild(info.build, installed)) return null;
  const completed = await completedCandidate(scope, parent, version);
  if (!completed) return null;
  const zip = target.endsWith("/candidate.zip");
  if (
    zip &&
    (typeof completed.zipDigest !== "string" || !/^[a-f0-9]{64}$/.test(completed.zipDigest))
  )
    return null;
  const archive = zip ? target : path.join(target, "Contents", "Resources", "app.asar");
  if ((await realpath(archive)) !== archive) return null;
  const handle = await open(archive, constants.O_RDONLY | constants.O_NOFOLLOW);
  let identity: BigIntStats;
  try {
    identity = await handle.stat({ bigint: true });
    if (!identity.isFile() || identity.uid !== scope.owner.uid || identity.dev !== scope.owner.dev)
      return null;
    const hash = createHash("sha256");
    for await (const bytes of handle.createReadStream({ autoClose: false })) hash.update(bytes);
    if (hash.digest("hex") !== (zip ? completed.zipDigest : completed.digest)) return null;
    if (zip && (await digestZipAsar(archive)) !== completed.digest) return null;
    if (!same(identity, await stat(archive))) return null;
  } finally {
    await handle.close();
  }
  return {
    async unchanged() {
      if (await stat(path.join(scope.root, "offline-rollbacks-v1", completed.token))) return false;
      return (
        await Promise.all(
          [...completed.entries, { file: archive, info: identity }].map(async (entry) =>
            same(entry.info, await stat(entry.file)),
          ),
        )
      ).every(Boolean);
    },
  };
}

type ArtifactKind = "archives" | "candidates" | "extracts";

export type OlderBuildRetry =
  | { kind: "archives"; version: string; slot: string; file: "candidate.zip" }
  | { kind: "candidates"; slot: string; file: "Neko Agent.app" | "candidate.app" | "candidate.zip" }
  | { kind: "extracts"; slot: string; file: "Neko Agent.app" | "Paseo.app" };

interface SweepInput {
  root: string;
  installedVersion: string;
  installedBuild?: string | null;
  currentToken: string;
  assertIdle(): Promise<void>;
  assertStillIdle?(): Promise<void>;
  inUse(target: string): Promise<boolean>;
  readVersion?: typeof readInstalledArtifactVersion;
  onRetained?(kind: string, error: unknown): void;
  onBusy?(target: OlderBuildRetry): void;
  retryTargets?: readonly OlderBuildRetry[];
  page?: { after: string | null; limit: number };
}

/** Call only while the provision/handoff fence and archive reader lease are held. */
export async function sweepOlderInstalledBuilds({
  root,
  installedVersion,
  installedBuild,
  currentToken,
  assertIdle,
  assertStillIdle,
  inUse,
  readVersion = readInstalledArtifactVersion,
  onRetained,
  onBusy,
  retryTargets,
  page,
}: SweepInput) {
  const result = {
    archives: 0,
    candidates: 0,
    extracts: 0,
    failed: 0,
    next: null as string | null,
  };
  let visited = 0;
  let last: string | null = null;
  if (!releasePattern.test(installedVersion)) return result;
  const rootStat = await stat(root);
  if (!rootStat?.isDirectory() || (await realpath(root)) !== root) return result;

  async function directory(target: string) {
    const info = await stat(target);
    return info?.isDirectory() &&
      info.uid === rootStat!.uid &&
      info.dev === rootStat!.dev &&
      (info.mode & 0o022n) === 0n &&
      (await realpath(target)) === target
      ? info
      : null;
  }
  async function list(target: string) {
    return (await directory(target)) ? (await readdir(target)).sort() : [];
  }

  const candidateScope = { root, owner: rootStat, directory };
  async function classifyCandidate(
    kind: "archives" | "candidates" | "extracts",
    parent: string,
    target: string,
    version: string,
  ) {
    if (strictlyOlder(version, installedVersion)) return { unchanged: async () => true };
    if (kind !== "candidates" || version !== installedVersion || !installedBuild) return null;
    return proveOlderCandidate(candidateScope, parent, target, version, installedBuild);
  }

  // One fresh signed-bundle check per bounded batch; the caller still validates its
  // lock, exact live daemon and update state before each destructive operation.
  const pending: Array<{
    kind: ArtifactKind;
    parent: string;
    target: string;
    retry: OlderBuildRetry;
    remove(): Promise<void>;
  }> = [];
  function retain(kind: "archives" | "candidates" | "extracts", error: unknown) {
    result.failed++;
    onRetained?.(kind, error);
  }
  async function flush() {
    if (!pending.length) return;
    const batch = pending.splice(0);
    await assertIdle();
    for (const item of batch) {
      try {
        if (await inUse(item.target)) {
          onBusy?.(item.retry);
          continue;
        }
      } catch (error) {
        retain(item.kind, error);
        continue;
      }
      // A changed shared state cancels the rest of this batch.
      await assertStillIdle!();
      try {
        await item.remove();
      } catch (error) {
        retain(item.kind, error);
      }
    }
  }

  async function visit(
    kind: "archives" | "candidates" | "extracts",
    parent: string,
    file: string,
    retry: OlderBuildRetry,
    expectedVersion?: string,
  ) {
    try {
      const before = await directory(parent);
      if (!before) return;
      const target = path.join(parent, file);
      const payload = await stat(target);
      const zip = file.endsWith(".zip");
      if (!payload || !(await eligiblePayload(candidateScope, target, payload, zip))) return;
      const normalVersion = await readVersion(target);
      const remnant = !normalVersion && !zip ? await readAsarOnlyRemnant(target, directory) : null;
      const version = normalVersion ?? remnant?.version;
      if (!version || (expectedVersion !== undefined && version !== expectedVersion)) return;
      const proof = await classifyCandidate(kind, parent, target, version);
      if (!proof) return;
      const remove = async () => {
        if (!(await proof.unchanged())) return;
        if (
          !same(before, await directory(parent)) ||
          !same(payload, await stat(target)) ||
          (remnant && !(await remnant.unchanged()))
        )
          return;
        // Remove only the payload, never approvals, receipts, or arbitrary slot contents.
        await rm(target, { recursive: !zip });
        result[kind]++;
      };
      if (assertStillIdle) {
        pending.push({ kind, parent, target, retry, remove });
      } else if (await inUse(target)) {
        onBusy?.(retry);
      } else {
        // Legacy callers still obtain a fresh full check for each candidate.
        await assertIdle();
        await remove();
      }
    } catch (error) {
      retain(kind, error);
    }
  }

  async function artifactParent(retry: OlderBuildRetry) {
    if (retry.kind === "archives") {
      const parsed = slotPattern.exec(retry.slot);
      return retry.file === "candidate.zip" &&
        parsed &&
        parsed[2] !== currentToken &&
        strictlyOlder(retry.version, installedVersion)
        ? path.join(root, "versions", retry.version, retry.slot)
        : null;
    }
    if (!tokenPattern.test(retry.slot) || retry.slot === currentToken) return null;
    if (retry.kind === "candidates")
      return retry.file === "Neko Agent.app" ||
        retry.file === "candidate.app" ||
        retry.file === "candidate.zip"
        ? path.join(root, "candidates", retry.slot)
        : null;
    if (
      retry.kind !== "extracts" ||
      (retry.file !== "Neko Agent.app" && retry.file !== "Paseo.app")
    )
      return null;
    const slot = path.join(root, "retention-scratch-v1", retry.slot);
    if (!(await directory(slot)) || (await stat(path.join(slot, "retire.lock")))) return null;
    return path.join(slot, "extracted");
  }

  async function visitInPage(retry: OlderBuildRetry) {
    const parent = await artifactParent(retry);
    if (!parent) return true;
    const key = `${retry.kind}/${path.relative(root, parent)}/${retry.file}`;
    if (page?.after && key <= page.after) return true;
    if (page && visited >= page.limit) {
      result.next = last;
      return false;
    }
    visited++;
    last = key;
    // A removal changes its parent's ctime. Finish an earlier sibling before
    // capturing another present payload in the same directory.
    if (
      pending.some((item) => item.parent === parent) &&
      (await stat(path.join(parent, retry.file)))
    )
      await flush();
    const expectedVersion = retry.kind === "archives" ? retry.version : undefined;
    await visit(retry.kind, parent, retry.file, retry, expectedVersion);
    if (pending.length === 4) await flush();
    return true;
  }

  async function visitArchives() {
    const versions = path.join(root, "versions");
    for (const version of await list(versions)) {
      if (!strictlyOlder(version, installedVersion)) continue;
      const versionRoot = path.join(versions, version);
      for (const slot of await list(versionRoot)) {
        if (!(await visitInPage({ kind: "archives", version, slot, file: "candidate.zip" })))
          return false;
      }
    }

    return true;
  }

  async function visitCandidates() {
    const candidates = path.join(root, "candidates");
    for (const slot of await list(candidates)) {
      for (const file of ["Neko Agent.app", "candidate.app"] as const) {
        if (!(await visitInPage({ kind: "candidates", slot, file }))) return false;
      }
      if (!(await visitInPage({ kind: "candidates", slot, file: "candidate.zip" }))) return false;
    }

    return true;
  }

  async function visitExtracts() {
    const scratch = path.join(root, "retention-scratch-v1");
    for (const slot of await list(scratch)) {
      for (const file of ["Neko Agent.app", "Paseo.app"] as const) {
        if (!(await visitInPage({ kind: "extracts", slot, file }))) return false;
      }
    }

    return true;
  }

  if (retryTargets) {
    // Retry is handed only exact selectors from the previous guarded sweep. No
    // listing or rehashing unrelated artifacts; rebuild identity and release proof.
    for (const retry of retryTargets) await visitInPage(retry);
  } else if ((await visitArchives()) && (await visitCandidates())) {
    await visitExtracts();
  }
  await flush();
  return result;
}
