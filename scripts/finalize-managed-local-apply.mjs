import { refreshInstalledRegistration } from "./queue-signed-maintenance.mjs";
// Exact post-Apply publication operator. It never runs Apply and never removes
// the live installation or pinned recovery bundles. An absent or ambiguous receipt leaves scratch intact.
import { retireExpiredLocalBuilds } from "./retire-expired-local-builds.mjs";
import { verificationSpool } from "./owned-verification-extract.mjs";
import { retireIncompatibleRenderers } from "./retire-incompatible-renderers.mjs";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual as equal, promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { installedVersionEntry } from "./installed-version-catalog.mjs";
import { promoteInstalledVersionArchive } from "./installed-version-promotion.mjs";
import { withLocalReleaseProducer } from "./local-release-producer-guard.mjs";
import { attemptInUse } from "./local-signing-attempts.mjs";
import {
  enrollManagedVerificationExtract,
  managedReviewInputs,
} from "./prepare-managed-local-release.mjs";
import {
  retirePublishedReleaseScratch,
  sealPublishedReleaseScratchRetirement,
} from "./published-release-scratch.mjs";

// Only the desktop workspace declares the server dependency in a clean release build.
const desktopRequire = createRequire(new URL("../packages/desktop/package.json", import.meta.url));
const {
  assertInstalledVersionArchiveLease,
  readReleasedDirectMaintenanceArchiveAuthority,
  resolveInstalledVersionArchive,
  withInstalledVersionArchiveLease,
} = await import(pathToFileURL(desktopRequire.resolve("@getpaseo/server/daemon-control")).href);
const { readDaemonInstance } = await import(
  pathToFileURL(desktopRequire.resolve("@getpaseo/server/daemon-files")).href
);

const exec = promisify(execFile);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const identity = ({ dev, ino }) => ({ dev: String(dev), ino: String(ino) });
const exists = (file) =>
  fs.lstat(file).then(
    () => true,
    (e) => {
      if (e.code === "ENOENT") return false;
      throw e;
    },
  );
const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export class ApplyReadbackPending extends Error {}
const appRequirement =
  '=anchor apple generic and identifier "sh.paseo.local" and certificate leaf[subject.OU] = "3S673N48Y4"';

async function privateDir(dir) {
  const s = await fs.lstat(dir);
  if (
    !s.isDirectory() ||
    s.uid !== process.getuid() ||
    (s.mode & 0o777) !== 0o700 ||
    (await fs.realpath(dir)) !== dir
  )
    throw Error("Unexpected release directory");
}

async function smallRecord(file) {
  const h = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await h.stat({ bigint: true });
    if (
      !s.isFile() ||
      s.uid !== BigInt(process.getuid()) ||
      s.nlink !== 1n ||
      (s.mode & 0o777n) !== 0o600n ||
      s.size > 131072n ||
      (await fs.realpath(file)) !== file
    )
      throw Error("Unexpected release record");
    const bytes = await h.readFile();
    const after = await fs.lstat(file, { bigint: true });
    if (!equal(identity(s), identity(after)) || s.ctimeNs !== after.ctimeNs)
      throw Error("Release record changed");
    return {
      bytes,
      id: { ...identity(s), sha256: sha(bytes) },
      value: JSON.parse(bytes.toString("utf8")),
    };
  } finally {
    await h.close();
  }
}

async function putOnce(file, value, assertCurrent) {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { mode: 0o700 }).catch((e) => {
    if (e.code !== "EEXIST") throw e;
  });
  await privateDir(dir);
  const tmp = path.join(dir, ".record-" + randomUUID());
  const h = await fs.open(tmp, "wx", 0o600);
  try {
    try {
      await h.writeFile(JSON.stringify(value));
      await h.sync();
    } finally {
      await h.close();
    }
    await assertCurrent();
    await fs.link(tmp, file).catch((e) => {
      if (e.code !== "EEXIST") throw e;
    });
  } finally {
    await fs.unlink(tmp);
  }
  if (!equal((await smallRecord(file)).value, value))
    throw Error("Existing release record conflicts");
  const parent = await fs.open(
    dir,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

async function signed(app) {
  if ((await fs.realpath(app)) !== app) throw Error("Signed bundle path changed");
  await exec("/usr/bin/codesign", ["--verify", "--strict", "--deep", "-R", appRequirement, app], {
    timeout: 30000,
    maxBuffer: 65536,
  });
}

function nativeProbe(installed, capability) {
  return async () => {
    const first = await readDaemonInstance(capability.original.home);
    if (!first) return null;
    const { stdout } = await exec(
      path.join(installed, "Contents/Resources/bin/paseo"),
      ["daemon", "status", "--home", capability.original.home, "--json"],
      { timeout: 15000, maxBuffer: 65536 },
    );
    const second = await readDaemonInstance(capability.original.home),
      status = JSON.parse(stdout);
    if (
      !second ||
      first.pid !== second.pid ||
      first.startedAt !== second.startedAt ||
      status.localDaemon !== "running" ||
      status.pid !== second.pid ||
      status.startedAt !== second.startedAt ||
      status.serverId !== second.serverId ||
      status.listen !== second.listen ||
      typeof status.daemonVersion !== "string"
    )
      throw Error("Live daemon identity changed");
    return {
      uid: second.uid,
      home: capability.original.home,
      pid: second.pid,
      startedAt: second.startedAt,
      serverId: second.serverId,
      listen: second.listen,
      version: status.daemonVersion,
    };
  };
}

export function managedApplyBundle({ token, digest, attemptId }) {
  if (
    !/^[a-f0-9]{32}$/.test(token) ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    !/^attempt-[A-Za-z0-9]{6}$/.test(attemptId)
  )
    throw Error("Exact installed release scope required");
  return { token, digest, attemptId };
}

export async function finalizeManagedLocalApply(request) {
  const root = await fs.realpath(source);
  return withLocalReleaseProducer((producer) => finalizeUnderLease(request, producer, root));
}

// Only a previously sealed producer for the exact applied token can resume.
// No installation, download, launch or Apply takes place on this path.
export async function resumePublishedBuild(producer, root, row) {
  const { token, build, head } = row;
  if (!/^[a-f0-9]{32}$/.test(token)) return;
  const deployment = path.join(await fs.realpath(os.userInfo().homedir), ".paseo-installed");
  const pointer = path.join(deployment, "applied-handoff-v1.json");
  if (!(await exists(pointer)) || (await smallRecord(pointer)).value.token !== token) return;
  const matches = (await producer.listSealedJobs()).filter(
    (entry) =>
      entry.producer.owned.root === root &&
      entry.producer.owned.binding.approvalToken === token &&
      entry.job.build === build &&
      entry.job.revision === head,
  );
  if (matches.length !== 1) return;
  const plan = await smallRecord(
    path.join(deployment, "maintenance-transactions-v1", token, "approved-plan.json"),
  );
  const attemptId = matches[0].producer.owned.id;
  await producer.assertHeld();
  return finalizeUnderLease({ token, digest: plan.id.sha256, attemptId }, producer, root);
}

// Apple submission creates an empty verification root before enrollment.
export function hasEnrollment(root, token) {
  return exists(path.join(root, verificationSpool, token, "owned-extract.json"));
}

// Resume only the final installer cleanup, even after the build checkout is gone.
export async function cleanupPublishedInstaller(request) {
  return withLocalReleaseProducer((producer) => finalizeUnderLease(request, producer, null));
}

async function verifyPublishedApp({
  deploymentRoot,
  proof,
  savedFile,
  attemptId,
  token,
  digest,
  installed,
  home,
}) {
  const approval = await smallRecord(path.join(deploymentRoot, "approved-update.json"));
  const record = await smallRecord(proof && (await exists(proof)) ? proof : savedFile);
  const prepared = record.value.proof ?? record.value;
  if (
    prepared.id !== attemptId ||
    prepared.signed !== true ||
    prepared.artifact?.token !== token ||
    approval.value.capability?.token !== token
  )
    throw Error("Wrong completed local release");
  const artifact = installedVersionEntry({
    token,
    revision: prepared.request.nextRevision,
    version: prepared.request.nextVersion,
    build: prepared.request.buildVersion,
    ...prepared.archive,
  });
  const applied = await smallRecord(path.join(deploymentRoot, "applied-handoff-v1.json"));
  if (applied.value.token !== token)
    throw new ApplyReadbackPending("Awaiting finalized applied token");
  const readLive = nativeProbe(installed, approval.value.capability);
  const { build: _build, bytes: _bytes, ...expected } = artifact;
  await signed(installed);
  const installedAsar = path.join(installed, "Contents/Resources/app.asar");
  const h = await fs.open(installedAsar, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash("sha256");
    for await (const chunk of h.createReadStream({ autoClose: false })) hash.update(chunk);
    if (hash.digest("hex") !== prepared.original.asarSha256)
      throw Error("Installed signed archive differs from the prepared release");
  } finally {
    await h.close();
  }
  const sealed = await readReleasedDirectMaintenanceArchiveAuthority(home, expected, readLive);
  if (sealed.planSha256 !== digest || sealed.candidate.asarSha256 !== prepared.original.asarSha256)
    throw Error("Installed Apply does not match the prepared release");
  return { approval, artifact, readLive, expected, sealed, prepared };
}

async function finalizeUnderLease(request, producer, root) {
  const { token, digest, attemptId } = managedApplyBundle(request);
  if (process.platform !== "darwin") throw Error("Native macOS maintenance required");
  const home = await fs.realpath(os.userInfo().homedir);
  const deploymentRoot = path.join(home, ".paseo-installed");
  const installed = path.join(home, "Documents/Paseo/Neko Agent.app");
  const attempt = root && path.join(root, ".lab/developer-id-attempts", attemptId);
  const proof = attempt && path.join(attempt, "managed-release-proof.json");
  const verificationRoot = attempt && path.join(attempt, ".paseo-installed");
  const referenceFile = path.join(deploymentRoot, "version-references-v1", token + ".json");
  const legacyZip = path.join(deploymentRoot, "candidates", token, "candidate.zip");
  const savedFile = path.join(deploymentRoot, "completed-producer-records-v1", token + ".json");
  await producer.assertHeld();
  if (await producer.readActive()) throw Error("Another release producer is active");
  const { approval, artifact, readLive, expected, sealed, prepared } = await verifyPublishedApp({
    deploymentRoot,
    proof,
    savedFile,
    attemptId,
    token,
    digest,
    installed,
    home,
  });
  const assertCurrent = async () => {
    await producer.assertHeld();
    if (
      !equal(await readReleasedDirectMaintenanceArchiveAuthority(home, expected, readLive), sealed)
    )
      throw Error("Released installation authority changed");
    return true;
  };
  const cleanup = async () =>
    retireAfterPublication({
      deploymentRoot,
      token,
      artifact,
      approval,
      sealed,
      assertCurrent,
      root,
      attemptId,
      digest,
      installed,
    });
  if (!root) {
    const receipt = (
      await smallRecord(
        path.join(deploymentRoot, "published-scratch-retirements-v1", token + ".json"),
      )
    ).value;
    if (
      receipt.kind !== "published-scratch-retirement" ||
      !equal(receipt.artifact, artifact) ||
      !equal(receipt.deploymentIdentity, sealed.deploymentIdentity)
    )
      throw Error("Missing finalized publication");
    return cleanup();
  }
  const scope = { deploymentRoot, operation: { kind: "publish", token } };
  const result = await withInstalledVersionArchiveLease(
    { ...scope, deploymentIdentity: sealed.deploymentIdentity, assertCurrent },
    async (lease) => {
      const authorize = () => assertInstalledVersionArchiveLease(lease, scope);
      if (await exists(legacyZip))
        throw Error(
          "Legacy installer ZIP already enrolled; retain it rather than create a duplicate",
        );
      const args = { root, updaterRoot: verificationRoot, attemptId, expectedToken: token };
      const verify = () => managedReviewInputs(args);
      if (!(await exists(referenceFile))) {
        if (!(await hasEnrollment(verificationRoot, token)))
          await enrollManagedVerificationExtract({ root, attemptId, expectedToken: token });
        const input = await verify();
        await authorize();
        await promoteInstalledVersionArchive({
          ...scope,
          deploymentIdentity: sealed.deploymentIdentity,
          artifact,
          sourceFile: input.zipPath,
          sourceIdentity: input.zipIdentity,
        });
        await putOnce(
          referenceFile,
          { schemaVersion: 1, kind: "installed-version-reference", artifact },
          authorize,
        );
      }
      const archive = await resolveInstalledVersionArchive({
        updaterRoot: deploymentRoot,
        deploymentIdentity: sealed.deploymentIdentity,
        expected: artifact,
      });
      if (archive.storage !== "versioned" || !equal(archive.artifact, artifact))
        throw Error("Exact canonical archive readback failed");
      const reference = (await smallRecord(referenceFile)).id;
      if (await exists(proof)) {
        const ownership = (await smallRecord(path.join(attempt, "producer-ownership.json"))).value;
        await putOnce(savedFile, { schemaVersion: 1, ownership, proof: prepared }, authorize);
      }
      const archiveFile = path.join(archive.directory, "candidate.zip");
      const archiveStat = await fs.lstat(archiveFile, { bigint: true });
      if (!archiveStat.isFile() || !equal(identity(archiveStat), archive.archiveIdentity))
        throw Error("Canonical archive path changed before producer cleanup");
      const published = {
        artifact,
        canonicalPath: archiveFile,
        review: digest,
        deploymentIdentity: sealed.deploymentIdentity,
        archiveIdentity: archive.archiveIdentity,
        reference,
      };
      return retirePublishedReleaseScratch(
        {
          producerRoot: root,
          verificationRoot,
          attemptId,
          artifact,
          deploymentRoot,
        },
        {
          withLease: (run) => run(),
          assertPublished: async () => {
            await authorize();
            await archive.assertReferenceUnchanged();
            const observed = await fs.lstat(archiveFile, { bigint: true });
            if (
              !observed.isFile() ||
              !equal(identity(observed), published.archiveIdentity) ||
              observed.ctimeNs !== archiveStat.ctimeNs ||
              observed.size !== archiveStat.size
            )
              throw Error("Canonical archive changed during producer cleanup");
            return published;
          },
          verifyProducer: async () => {
            const input = await verify();
            await Promise.all([signed(input.signedApp), signed(input.extractedApp)]);
            return [input.extractedApp, input.signedApp, input.zipPath];
          },
          inUse: attemptInUse,
          sealRetirement: (witness) =>
            sealPublishedReleaseScratchRetirement(deploymentRoot, witness),
        },
      );
    },
  );
  if (result.state !== "published-scratch-retired") return result;
  try {
    const summary = await cleanup();
    console.error("Local release cleanup", JSON.stringify(summary));
    if (summary.retained.some((item) => item.stage === "installer" && item.reason === "in use")) {
      return { state: "retained-in-use" };
    }
  } catch (error) {
    console.error("Local release cleanup deferred", error.message);
  }
  try {
    await assertCurrent();
    const versions = retireIncompatibleRenderers("book", true);
    if (versions.length) console.error("Retired incompatible renderers", versions);
  } catch (error) {
    console.error("Renderer cleanup deferred", error.message);
  }
  return result;
}

async function retireAfterPublication({
  deploymentRoot,
  token,
  artifact,
  approval,
  sealed,
  assertCurrent,
  root,
  attemptId,
  digest,
  installed,
}) {
  const retirement = {
    deploymentRoot,
    operation: {
      kind: "retire",
      currentToken: token,
      installedRevision: artifact.revision,
      approvalDigest: approval.id.sha256,
    },
  };
  return withInstalledVersionArchiveLease(
    { ...retirement, deploymentIdentity: sealed.deploymentIdentity, assertCurrent },
    (lease) =>
      retireExpiredLocalBuilds({
        root: deploymentRoot,
        current: artifact,
        producer: root ? { source: root, attemptId } : undefined,
        currentOnly: !root,
        async beforeStageRemoval(app) {
          await assertCurrent();
          await signed(installed);
          const warnings = await refreshInstalledRegistration(installed, app);
          if (warnings.length) console.warn("Application registration", warnings);
        },
        digest,
        record: smallRecord,
        resolveArchive: (target) =>
          resolveInstalledVersionArchive({
            updaterRoot: deploymentRoot,
            deploymentIdentity: sealed.deploymentIdentity,
            expected: target,
          }),
        authorize: () => assertInstalledVersionArchiveLease(lease, retirement),
        verifyApp: signed,
        async measure(app) {
          const { stdout } = await exec("/usr/bin/du", ["-sk", app], { timeout: 15000 });
          return Number.parseInt(stdout, 10) * 1024;
        },
        async inUse(file) {
          if (!file.endsWith(".zip")) return attemptInUse(file);
          try {
            await exec("/usr/sbin/lsof", ["-nP", "-t", "--", file], { timeout: 5000 });
            return true;
          } catch (error) {
            return error.code !== 1 || Boolean(error.stdout || error.stderr);
          }
        },
      }),
  );
}

// Retrying publication is separate from Apply. No staged app is reopened.
export async function finalizeManagedLocalApplyWithRetry(
  scope,
  { finalize = finalizeManagedLocalApply, now = Date.now, pause = delay } = {},
) {
  // Publication may race the installed app's own post-Apply retirement pass.
  // Never retry Apply, steal a lock or reuse a previous authority check.
  const start = now();
  let deadline = start + 180_000;
  let backoff = 1500;
  for (;;) {
    try {
      const result = await finalize(scope);
      if (result.state !== "retained-in-use" || now() >= deadline) return result;
    } catch (error) {
      // The newly opened desktop can still be writing its own finalization
      // intent. Wait for it to finish without claiming or resuming that intent.
      const busy =
        ["InstalledUpdateFinalizationBusy", "InstalledVersionArchiveBusy"].includes(
          error?.constructor?.name,
        ) || error?.message === "Installed finalization requires explicit resumeDigest recovery";
      if (!(error instanceof ApplyReadbackPending) && !busy) throw error;
      // Large archive histories can keep the desktop sweeping for several
      // minutes. Extend only for observed contention, never for a bad proof.
      if (busy) deadline = start + 900_000;
      if (now() >= deadline) throw error;
      if (busy) backoff = Math.min(10_000, backoff * 2);
    }
    await pause(Math.max(0, Math.min(backoff, deadline - now())));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 5) throw Error("Usage: TOKEN PLAN_SHA256 ATTEMPT_ID");
    const [, , token, digest, attemptId] = process.argv;
    console.log(
      JSON.stringify(await finalizeManagedLocalApplyWithRetry({ token, digest, attemptId })),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
