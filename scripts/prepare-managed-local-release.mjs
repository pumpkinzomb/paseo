import { inspectManagedAttemptRetirementReadiness } from "./published-release-scratch.mjs";
// Build and enroll one reproducible verification copy for a future private offer.
// A successful receipt is never approval, registration, Apply or notarization.
import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { promoteInstalledVersionArchive } from "./installed-version-promotion.mjs";
import { fileURLToPath } from "node:url";
import {
  attemptInUse,
  createManagedSigningAttempt,
  reclaimManagedPreSignAttempt,
  runManagedSigning,
  retireTerminalManagedAttempt,
  readSigningTerminalReason,
  verifyManagedSigningAttempt,
} from "./local-signing-attempts.mjs";
import { verifyLocalReleaseVersions } from "./local-release-version.mjs";
import {
  buildManagedProductionInputs,
  checkpointLocalReleaseVersion,
  readCommittedLocalRelease,
} from "./managed-local-release-source.mjs";
import {
  verificationSpool,
  snapshotOwnedVerificationBundle,
  withOwnedVerificationExtraction,
} from "./owned-verification-extract.mjs";
import {
  readReleaseArchiveProof,
  createZip,
  extractZip,
  smokeLocalBundle,
  verifyLocalBundle,
  verifyPhysicalBundleParity,
} from "./local-release-verification.mjs";

import {
  pinFreshReleaseExtraction,
  reclaimFreshReleaseExtraction,
} from "./managed-release-extract-lifecycle.mjs";

import { exactProducerJob, withLocalReleaseProducer } from "./local-release-producer-guard.mjs";
import { withBuildWorkspace } from "./release-build-workspace.mjs";
import { planManagedReleasePlacement } from "./managed-release-placement.mjs";
import { resolveInstalledVersionArchive } from "../packages/server/src/server/installed-version-archive-reader.ts";

const sha = /^[a-f0-9]{64}$/;
const tokenPattern = /^[a-f0-9]{32}$/;
const revision = /^[a-f0-9]{40}$/;
const version = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const build = /^\d{8}\.\d+\.\d+$/;
const attemptIdPattern = /^attempt-[A-Za-z0-9]{6}$/;
const rootOfScript = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const token = () => randomBytes(16).toString("hex");

function assertRequest(request) {
  if (
    !revision.test(request.nextRevision) ||
    !revision.test(request.sourceTree) ||
    !version.test(request.nextVersion) ||
    !build.test(request.buildVersion) ||
    !revision.test(request.predecessorRevision) ||
    request.nextRevision === request.predecessorRevision
  )
    throw Error("Invalid exact release request");
}

function attemptPaths(root, id, approvalToken) {
  if (!attemptIdPattern.test(id) || !tokenPattern.test(approvalToken))
    throw Error("Invalid managed prepare identities");
  const attempt = path.join(root, ".lab", "developer-id-attempts", id);
  const scratch = path.join(attempt, "verified-extract");
  return {
    attempt,
    original: path.join(attempt, "output/mac-arm64/Neko Agent.app"),
    scratch,
    scratchApp: path.join(scratch, "Neko Agent.app"),
    zip: path.join(attempt, "candidate.zip"),
    receipt: path.join(attempt, "managed-release-proof.json"),
  };
}

function assertSignedMatch(original, extracted) {
  if (
    !sha.test(original.asarSha256) ||
    original.asarSha256 !== extracted.asarSha256 ||
    !Number.isSafeInteger(original.nestedMachOCount) ||
    original.nestedMachOCount < 2 ||
    original.nestedMachOCount !== extracted.nestedMachOCount ||
    !original.mainTimestamp ||
    original.mainTimestamp !== extracted.mainTimestamp ||
    JSON.stringify(original.packagedVersion) !== JSON.stringify(extracted.packagedVersion)
  )
    throw Error("Signed original and extract evidence differ");
}

async function checkReleaseSpace(root, additionalGiB) {
  const space = await fs.statfs(root, { bigint: true });
  if (space.bsize * space.bavail < BigInt(8 + additionalGiB) * 1024n ** 3n)
    throw Error("Managed release would breach the isolated lab's 8 GiB disk reserve");
}

function assertSameJson(observed, expected, errorMessage) {
  if (JSON.stringify(observed) !== JSON.stringify(expected)) throw Error(errorMessage);
}

const defaultPorts = {
  source: readCommittedLocalRelease,
  checkpoint: checkpointLocalReleaseVersion,
  buildProduction: buildManagedProductionInputs,
  checkVersions: verifyLocalReleaseVersions,
  checkSpace: checkReleaseSpace,
  signing: runManagedSigning,
  createAttempt: createManagedSigningAttempt,
  verifyAttempt: verifyManagedSigningAttempt,
  allocateToken: token,
  retireTerminalAttempt: retireTerminalManagedAttempt,
  verifyBundle: verifyLocalBundle,
  zipBundle: createZip,
  hashArchive: readReleaseArchiveProof,
  unzipBundle: extractZip,
  parity: verifyPhysicalBundleParity,
  smoke: smokeLocalBundle,
};

function assertPrepareArgs(releaseVersion, buildVersion, predecessorRevision, ephemeralExtract) {
  if (typeof ephemeralExtract !== "boolean") throw Error("Expected exact extraction lifecycle");
  if (
    !version.test(releaseVersion) ||
    releaseVersion === buildVersion ||
    !build.test(buildVersion) ||
    !revision.test(predecessorRevision)
  )
    throw Error("Explicit release version, macOS build number and exact predecessor required");
}

async function replayBeforeReservation(control, ports, committed, versionRequested) {
  if (committed.nextVersion !== versionRequested) return null;
  const sealed = await control.readJob(exactProducerJob(committed));
  return sealed ? readSealedProducer(sealed.producer, committed, ports) : null;
}

async function startProducer(
  { root, releaseVersion, buildVersion, predecessorRevision, ephemeralExtract = false, placement, diagnostics },
  overrides,
  control,
) {
  const ports = { ...defaultPorts, ...overrides };
  const {
    source,
    checkpoint,
    buildProduction,
    checkVersions,
    checkSpace,
    signing,
    createAttempt,
    allocateToken,
  } = ports;
  assertPrepareArgs(releaseVersion, buildVersion, predecessorRevision, ephemeralExtract);
  if (control && ephemeralExtract)
    throw Error(
      "Managed publication requires an enrolled verification extract; automatic custody retires it after publication",
    );
  if (control) {
    await recoverPriorProducer(control, ports);
    const committed = source(root, buildVersion, predecessorRevision);
    await control.assertBuildNotRetained(exactProducerJob(committed));
    const replay = await replayBeforeReservation(control, ports, committed, releaseVersion);
    if (replay) return { early: replay };
  }
  await checkSpace(root, 2);
  const versionCommit = await checkpoint({ root, releaseVersion });
  const request = source(root, buildVersion, predecessorRevision);
  assertRequest(request);
  if (request.nextVersion !== releaseVersion || request.nextRevision !== versionCommit.revision)
    throw Error("Managed checkpoint is not the exact requested release source/version");
  const expectedVersions = { repoRoot: root, expectedVersion: releaseVersion };
  const sourceVersions = await checkVersions(expectedVersions);
  const job = exactProducerJob(request);
  const sealed = await control?.readJob(job);
  if (sealed) return { early: await readSealedProducer(sealed.producer, request, ports) };
  const approvalToken = allocateToken();
  if (!tokenPattern.test(approvalToken)) throw Error("Invalid fresh release token");
  const ownedAttempt = await createAttempt(root, { approvalToken, request });
  const active = { schema: 1, job, ownedAttempt, ephemeralExtract, phase: "pre-sign" };
  await control?.setActive(active);
  let production;
  try {
    production = await buildProduction({
      root,
      plan: versionCommit.plan,
      ...(diagnostics ? { diagnostics } : {}),
      approvalToken,
      ownedAttempt,
    });
    assertSameJson(
      request,
      source(root, buildVersion, predecessorRevision),
      "Committed source changed during production compilation",
    );
    await placement?.assertProducer(root);
    await checkSpace(root, 2);
  } catch (error) {
    if (control) {
      try {
        await recoverPriorProducer(control, ports);
      } catch (cleanupError) {
        error.cleanupError = cleanupError.message;
      }
    }
    throw error;
  }
  await control?.setActive({ ...active, phase: "signing" });
  const signed = await signing(root, buildVersion, { predecessorRevision, ownedAttempt });
  // Managed builder already handled eligible failed output. Never begin archive,
  // spool, or review prep on an interrupted or unsigned failure.
  if (signed.state !== "build-complete" || signed.status !== 0) {
    if (signed.state === "unsigned-failure-reclaimed") await control?.setActive(null);
    else if (control && signed.state === "failure-retained") {
      const marker = path.join(ownedAttempt.attempt, "terminal-builder-exit.json");
      if (
        await fs.lstat(marker).then(
          () => true,
          (error) => {
            if (error.code === "ENOENT") return false;
            throw error;
          },
        )
      ) {
        try {
          const cleanup = await retireTerminalManagedAttempt(
            root,
            ownedAttempt,
            "failed-signing",
            control.assertHeld,
          );
          await control.setActive(null);
          return { early: { ...signed, state: "failed-signing-cleaned", cleanup } };
        } catch (error) {
          return { early: { ...signed, cleanupError: error.message } };
        }
      }
    }
    return { early: signed };
  }
  return {
    root,
    request,
    expectedVersions,
    sourceVersions,
    versionCommit,
    approvalToken,
    ownedAttempt,
    active,
    production,
    signed,
    ephemeralExtract,
    buildVersion,
    predecessorRevision,
    placement,
  };
}

async function prepareUnderProducer(args, overrides, control) {
  const next = await startProducer(args, overrides, control);
  if (next.early) return next.early;
  const {
    root,
    request,
    expectedVersions,
    sourceVersions,
    versionCommit,
    approvalToken,
    ownedAttempt,
    active,
    production,
    signed,
    ephemeralExtract,
    buildVersion,
    predecessorRevision,
    placement,
  } = next;
  const {
    source,
    checkVersions,
    checkSpace,
    verifyAttempt,
    verifyBundle,
    zipBundle,
    hashArchive,
    unzipBundle,
    parity,
    smoke,
    extractionActive,
    extractionRetryWait,
    retireTerminalAttempt,
  } = { ...defaultPorts, ...overrides };
  await placement?.assertProducer(root);
  const paths = attemptPaths(root, signed.id, approvalToken);
  if (
    signed.id !== ownedAttempt.id ||
    paths.attempt !== ownedAttempt.attempt ||
    signed.output !== path.dirname(path.dirname(paths.original))
  )
    throw Error("Managed signer did not produce the assigned fresh location");
  await verifyAttempt(root, ownedAttempt);
  await checkSpace(root, 1);
  const original = await verifyBundle(paths.original, request);
  await zipBundle(paths.original, paths.zip);
  const zipProof = await hashArchive(paths.zip);
  const { archive, identity: archiveIdentity } = zipProof;
  const artifact = {
    token: approvalToken,
    candidateDigest: archive.sha256,
    nextRevision: request.nextRevision,
    nextVersion: request.nextVersion,
  };
  await smoke(paths.original, path.join(paths.attempt, "original-smoke"), original.asarSha256);
  await verifyAttempt(root, ownedAttempt);
  const scratch = await pinFreshReleaseExtraction(paths.attempt);
  let extractedAtStart,
    publishingProof = false;
  const cleanup = (outcome) =>
    reclaimFreshReleaseExtraction(scratch, extractedAtStart, outcome, {
      active: extractionActive,
      wait: extractionRetryWait,
      verify: async () => {
        await verifyAttempt(root, ownedAttempt);
        assertSameJson(zipProof, await hashArchive(paths.zip), "Retained candidate ZIP changed");
      },
    });
  try {
    await unzipBundle(paths.zip, paths.scratch);
    extractedAtStart = await snapshotOwnedVerificationBundle(paths.scratchApp);
    const observed = await verifyBundle(paths.scratchApp, request);
    assertSignedMatch(original, observed);
    await smoke(paths.scratchApp, path.join(paths.attempt, "extracted-smoke"), observed.asarSha256);
    const identicalPhysicalRecords = await parity(paths.original, paths.scratchApp);
    if (!Number.isSafeInteger(identicalPhysicalRecords) || identicalPhysicalRecords < 2)
      throw Error("Missing complete physical archive parity");
    const verifiedScratch = await snapshotOwnedVerificationBundle(paths.scratchApp);
    if (!exactScratch(verifiedScratch, extractedAtStart))
      throw Error("Verified extraction changed while in use");
    assertSameJson(
      zipProof,
      await hashArchive(paths.zip),
      "Candidate archive changed during verification",
    );
    assertSameJson(
      request,
      source(root, buildVersion, predecessorRevision),
      "Committed source changed during release preparation",
    );
    assertSameJson(
      sourceVersions,
      await checkVersions(expectedVersions),
      "Workspace version parity changed during release preparation",
    );
    const receipt = {
      schemaVersion: 1,
      id: signed.id,
      request,
      sourceVersions,
      versionMetadataPaths: versionCommit.synced,
      production,
      artifact,
      archive,
      archiveIdentity,
      verifiedScratch,
      ...(ephemeralExtract ? { verificationExtractPolicy: "ephemeral" } : {}),
      ...(control ? { scratchLayout: "owned-attempt-v1" } : {}),
      original,
      identicalPhysicalRecords,
      windowlessOriginal: true,
      windowlessExtracted: true,
      signed: true,
      registered: false,
      detected: false,
      applied: false,
    };
    await verifyAttempt(root, ownedAttempt);
    await placement?.assertProducer(root);
    publishingProof = true;
    const file = await fs.open(paths.receipt, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(receipt, null, 2) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    const attemptDirectory = await fs.open(paths.attempt, "r");
    try {
      await attemptDirectory.sync();
    } finally {
      await attemptDirectory.close();
    }
    if (control) {
      await sealCurrentProducer(control, active, receipt);
      await retireOlderUnofferedBuilds(control, active.job);
    }
    const extractState = ephemeralExtract ? await cleanup("verified-no-downstream-consumer") : null;
    return {
      id: signed.id,
      state: "verified-in-isolated-scratch",
      signedApp: paths.original,
      ...(ephemeralExtract
        ? { scratchApp: null, verificationExtract: extractState }
        : { scratchApp: paths.scratchApp }),
      zipPath: paths.zip,
      status: 0,
      receipt: paths.receipt,
      approvalToken,
    };
  } catch (error) {
    // Do not infer ownership from a partial unzip, a mutated tree or uncertain
    // receipt publication. Preserve the original verification error unchanged.
    if (extractedAtStart && !publishingProof) {
      const extraction = await cleanup("verification-failed");
      if (control && extraction === "reclaimed") {
        try {
          await retireTerminalAttempt(root, ownedAttempt, "discarded-verification-failed", control.assertHeld);
          // A signed but failed attempt must not reuse its macOS build number.
          await control.retainInterruptedSigning({ ...active, phase: "signing" });
        } catch (cleanupError) {
          error.cleanupError = cleanupError.message;
        }
      }
    }
    throw error;
  }
}

export async function prepareManagedLocalRelease(args, overrides = {}) {
  const producer = overrides.producerGuard ?? withLocalReleaseProducer;
  return producer(async (control) => {
    await args.placement?.assertProducer(args.root);
    return prepareUnderProducer(args, overrides, control);
  });
}

/** Native operator entry for a new isolated project producer. The provisioner
 * makes a fresh clone in this parent; existing project and task roots remain
 * where they were. The ordinary mounted archive rules still apply downstream. */
export async function prepareManagedProjectRelease(
  { placementInput, provisionIsolatedProducer, isolateBuild = false, verifyOnly, ...release },
  placementPorts,
  overrides = {},
) {
  const producer = overrides.producerGuard ?? withLocalReleaseProducer;
  return producer(async (control) => {
    const placement = await planManagedReleasePlacement(placementInput, placementPorts);
    await placement.assertCurrent();
    if (isolateBuild) {
      return withBuildWorkspace(
        {
          placement, control, build: release.buildVersion, verifyOnly: Boolean(verifyOnly),
          async resumePublished(...args) {
            const { resumePublishedBuild } = await import("./finalize-managed-local-apply.mjs");
            return resumePublishedBuild(...args);
          },
        },
        (paths) => provisionIsolatedProducer({
          ...paths, source: placement.source, assertCurrent: placement.assertCurrent,
        }),
        async (root, diagnostics, tmpdir) => {
          if (verifyOnly) {
            await verifyOnly({ root, logDir: diagnostics, tmpdir, assertCurrent: placement.assertCurrent });
            await placement.assertProducer(root);
            return { state: "test-passed", status: 0 };
          }
          return prepareUnderProducer({ ...release, root, placement, diagnostics }, overrides, control);
        },
      );
    }
    const root = await provisionIsolatedProducer({
      source: placement.source,
      scratchParent: placement.scratchParent,
      assertCurrent: placement.assertCurrent,
    });
    await placement.assertProducer(root);
    return prepareUnderProducer({ ...release, root, placement }, overrides, control);
  });
}

/** Offer ownership is checked by the terminal reclaimer. Select by numeric
 * release first, then build, across registered producer workspaces. */
export function isOlderManagedProducerJob(job, current) {
  if (job.namespace !== current.namespace) return false;
  const compare = (a, b) => {
    const triplet = /^\d+\.\d+\.\d+$/;
    if (!triplet.test(a) || !triplet.test(b)) return null;
    const x = a.split(".").map(BigInt),
      y = b.split(".").map(BigInt);
    for (let i = 0; i < x.length; ++i) {
      if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    }
    return 0;
  };
  const release = compare(job.version, current.version);
  return release === -1 || (release === 0 && compare(job.build, current.build) === -1);
}

async function retireOlderUnofferedBuilds(control, current) {
  if (!control.listSealedJobs) return;
  try {
    for (const { job, producer } of await control.listSealedJobs()) {
      if (!isOlderManagedProducerJob(job, current)) continue;
      try {
        await retireTerminalManagedAttempt(
          producer.owned.root,
          producer.owned,
          "discarded-unoffered",
          control.assertHeld,
        );
      } catch (error) {
        // A referenced build, changed inode or uncertain consumer remains intact.
        console.warn("Superseded local attempt retained:", error.message);
      }
    }
  } catch (error) {
    console.warn("Local release cleanup inventory skipped:", error.message);
  }
}

async function sealCurrentProducer(control, active, receipt) {
  await control.sealJob(active.job, {
    owned: active.ownedAttempt,
    ephemeralExtract: active.ephemeralExtract,
    archive: receipt.archive,
  });
  await control.setActive(null);
}

export function staleBundleNameHarness(text) {
  const failures = text.split(/^not ok /m);
  return failures.length === 4 && text.includes("# tests 4\n") && text.includes("# fail 3\n") &&
    failures.slice(1).every((failure, i) =>
      failure.startsWith(String(i + 2) + " - ") &&
      failure.includes("expected: 'Paseo.app'") &&
      failure.includes("actual: 'Neko Agent.app'") &&
      failure.includes("signedAppPaths (") &&
      failure.includes("code: 'ERR_ASSERTION'"));
}

export function missingElectronHelperFailure(text) {
  return /^\[\d{4}\/\d{6}\.\d+:FATAL:electron\/shell\/app\/electron_main_delegate_mac\.mm:\d+\] Unable to find helper app$/.test(text.trim());
}

// A terminal original smoke failure is neither a signing failure nor a
// verified release. Preserve the owned archive and retire only its active slot.
export async function retainRejectedOriginalSmoke({ root, attemptId }) {
  if (!attemptIdPattern.test(attemptId ?? ""))
    throw Error("Expected exact failed original smoke attempt");
  return withLocalReleaseProducer(async (control) => {
    const active = await control.readActive();
    const owned = active?.ownedAttempt;
    const request = owned?.binding?.request;
    if (
      active?.schema !== 1 || active.phase !== "signing" ||
      owned.root !== root || owned.id !== attemptId ||
      !request || !isExactJob(active.job, exactProducerJob(request)) ||
      (await control.readJob(active.job))
    ) throw Error("No matching unsealed signing attempt");
    const release = readCommittedLocalRelease(root, request.buildVersion, request.predecessorRevision);
    if (release.nextRevision === request.nextRevision || release.nextVersion !== request.nextVersion)
      throw Error("Expected a different committed fix for the same release");
    const scope = attemptPaths(root, owned.id, owned.binding.approvalToken);
    const rejectIfExists = async (file) => {
      try { await fs.lstat(file); } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      throw Error("Failed attempt has verification or installed release references");
    };
    const verifyUnpublished = async () => {
      await control.assertHeld();
      await verifyManagedSigningAttempt(root, owned);
      if (await attemptInUse(scope.attempt)) throw Error("Failed attempt is still in use");
      await rejectIfExists(scope.receipt);
      await rejectIfExists(scope.scratch);
      const updater = path.join(await fs.realpath(os.userInfo().homedir), ".paseo-installed");
      const t = owned.binding.approvalToken;
      for (const relative of [`candidates/${t}`, `version-references-v1/${t}.json`,
        `maintenance-transactions-v1/${t}`, `published-scratch-retirements-v1/${t}.json`]) {
        await rejectIfExists(path.join(updater, relative));
      }
      for (const relative of ["approved-update.json","applied-handoff-v1.json","daemon-update-v1/approval.json"]) {
        let row;
        try { row = await readPrivateProof(path.join(updater, relative)); }
        catch (e) { if (e.code === "ENOENT") continue; throw e; }
        if ((row.capability?.token ?? row.token) === t) throw Error("Failed attempt is referenced");
      }
    };
    await verifyUnpublished();
    const smokeDir = path.join(scope.attempt, "original-smoke");
    const smokeLog = path.join(smokeDir, "runtime-smoke.log");
    if ((await fs.realpath(smokeLog)) !== smokeLog)
      throw Error("Original smoke log is not an owned physical path");
    const file = await fs.open(smokeLog, constants.O_RDONLY | constants.O_NOFOLLOW);
    let text;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
          (stat.mode & 0o777) !== 0o600 || stat.size > 8192) throw Error("Invalid smoke log");
      text = await file.readFile("utf8");
    } finally { await file.close(); }
    const expected = "error: unknown option '--paseo-runtime-smoke=" + smokeDir + "'";
    let failureReason = "unhandled-runtime-smoke-option";
    if (missingElectronHelperFailure(text)) {
      failureReason = "missing-electron-helper";
    } else if (!text.split(/\r?\n/).includes(expected)) {
      const startup = text.trim().split(/\r?\n/).flatMap((line) => {
        try { return [JSON.parse(line)]; } catch { return []; }
      }).filter((row) => row?.mode === "runtime-smoke");
      if (
        startup.length !== 1 || startup[0].ok !== true || typeof startup[0].root !== "string" ||
        path.dirname(startup[0].root) !== smokeDir ||
        !path.basename(startup[0].root).startsWith("paseo-runtime-smoke-")
      ) throw Error("Original startup failure was not proven");
      const workerTest = path.join(root, "scripts/packaged-project-dependency-worker.test.mjs");
      const workerLog = path.join(smokeDir, "packaged-dependency-worker.log");
      if ((await fs.realpath(workerLog)) !== workerLog)
        throw Error("Missing-harness log is not an owned physical path");
      const worker = await fs.open(workerLog, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await worker.stat();
        if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
            (stat.mode & 0o777) !== 0o600 || stat.size > 8192)
          throw Error("Unexpected verification harness log");
        const failure = (await worker.readFile("utf8")).trim();
        if (staleBundleNameHarness(failure)) {
          failureReason = "stale-packaged-bundle-name";
        } else if (failure === ("Could not find '" + workerTest + "'")) {
          failureReason = "missing-packaged-dependency-test-harness";
        } else {
          throw Error("Exact verification harness failure was not proven");
        }
      } finally { await worker.close(); }
    }
    const bundle = await verifyLocalBundle(scope.original, request);
    const zip = await readReleaseArchiveProof(scope.zip);
    await verifyUnpublished();
    const record = path.join(scope.attempt, "retained-original-smoke-failure.json");
    const data = JSON.stringify({ schema:1, reason:failureReason,
      attemptId, request, zip, asarSha256:bundle.asarSha256, fixedRevision:release.nextRevision });
    let existing;
    try { existing = await readPrivateProof(record); }
    catch (e) { if (e.code !== "ENOENT") throw e; }
    if (existing) {
      assertSameJson(existing, JSON.parse(data), "Prior failure retention record differs");
    } else {
      const handle = await fs.open(record, "wx", 0o600);
      try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
      const directory = await fs.open(scope.attempt, "r");
      try { await directory.sync(); } finally { await directory.close(); }
    }
    await control.assertHeld();
    await control.setActive(null);
    return { id: attemptId, state: "unverified-failed-archive-retained" };
  });
}

// Unlike a successful signing recovery, this operator action never promotes,
// signs, removes, or opens the incomplete app. Future builds need a new number.
export async function retainInterruptedSigningAttempt(
  { root, attemptId, buildVersion },
  {
    producerGuard = withLocalReleaseProducer,
    verifyAttempt = verifyManagedSigningAttempt,
    activeInUse = attemptInUse,
    updaterRoot = path.join(os.userInfo().homedir, ".paseo-installed"),
  } = {},
) {
  if (!attemptIdPattern.test(attemptId ?? "") || !build.test(buildVersion ?? ""))
    throw Error("Expected exact interrupted signing attempt and build number");
  return producerGuard(async (control) => {
    const active = await control.readActive();
    const owned = active?.ownedAttempt;
    const request = owned?.binding?.request;
    if (
      active?.schema !== 1 || active.phase !== "signing" || owned?.root !== root ||
      owned.id !== attemptId || !request || request.buildVersion !== buildVersion ||
      !isExactJob(active.job, exactProducerJob(request)) || (await control.readJob(active.job))
    )
      throw Error("No matching unsealed signing checkpoint");
    const approvalToken = owned.binding.approvalToken;
    const scope = attemptPaths(root, attemptId, approvalToken);
    if (owned.attempt !== scope.attempt) throw Error("Unexpected signing attempt path");
    const absent = async (file) => {
      try { await fs.lstat(file); }
      catch (err) { if (err.code === "ENOENT") return; throw err; }
      throw Error("Attempt has release evidence or update references; retain through normal recovery");
    };
    const validate = async () => {
      await control.assertHeld();
      await verifyAttempt(root, owned);
      if (await activeInUse(scope.attempt)) throw Error("Signing attempt is still in use");
      for (const file of [
        scope.receipt, scope.zip, scope.scratch,
        ...["terminal-builder-exit.json", "original-smoke", ".paseo-installed"].map(
          (name) => path.join(scope.attempt, name),
        ),
        ...[
          `candidates/${approvalToken}`, `version-references-v1/${approvalToken}.json`,
          `maintenance-transactions-v1/${approvalToken}`,
          `published-scratch-retirements-v1/${approvalToken}.json`,
        ].map((name) => path.join(updaterRoot, name)),
      ]) await absent(file);
      for (const file of [
        "approved-update.json", "applied-handoff-v1.json", "daemon-update-v1/approval.json",
      ]) {
        const row = await readPrivateProof(path.join(updaterRoot, file)).catch((err) => {
          if (err.code === "ENOENT") return null;
          throw err;
        });
        if ((row?.capability?.token ?? row?.token) === approvalToken)
          throw Error("Attempt is referenced by the updater");
      }
    };
    await validate();
    await validate();
    await control.retainInterruptedSigning(active);
    return { id: owned.id, buildVersion, state: "interrupted-signing-retained" };
  });
}

async function recoverPriorProducer(control, ports) {
  const prior = await control.readActive();
  if (!prior) return;
  const { ownedAttempt: owned, job, phase } = prior;
  if (
    prior.schema !== 1 ||
    !owned?.binding?.request ||
    !isExactJob(job, exactProducerJob(owned.binding.request))
  )
    throw Error("Untrusted interrupted release producer state");
  if (phase === "pre-sign") {
    await (ports.reclaimPreSign ?? reclaimManagedPreSignAttempt)(
      owned.root,
      owned,
      control.assertHeld,
    );
    await control.setActive(null);
    return;
  }
  if (phase !== "signing") throw Error("Unknown interrupted release producer phase");
  const sealed = await control.readJob(job);
  if (sealed) {
    await readSealedProducer(sealed.producer, owned.binding.request, ports);
    await control.setActive(null);
    return;
  }
  const optionalRecord = (name) => readPrivateProof(path.join(owned.attempt, name)).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  let retiredReason = await readSigningTerminalReason(owned);
  if (!retiredReason) {
    const builderExit = await optionalRecord("terminal-builder-exit.json");
    const extraction = await optionalRecord("verification-extract-cleanup-result.json");
    if (builderExit && extraction) throw Error("Conflicting terminal release evidence");
    if (builderExit) retiredReason = "failed-signing";
    if (extraction?.state === "reclaimed" && extraction.outcome === "verification-failed")
      retiredReason = "discarded-verification-failed";
  }
  if (retiredReason) {
    // These records select a recovery path, never authorize deletion. The
    // existing reclaimer checks exact producer, updater references and writers.
    await ports.retireTerminalAttempt(owned.root, owned, retiredReason, control.assertHeld);
    if (retiredReason === "discarded-verification-failed")
      await control.retainInterruptedSigning(prior);
    else await control.setActive(null);
    return;
  }
  await ports.verifyAttempt(owned.root, owned);
  const paths = attemptPaths(owned.root, owned.id, owned.binding.approvalToken);
  try {
    await fs.lstat(paths.receipt);
  } catch (error) {
    if (error.code === "ENOENT")
      throw Error("Earlier signing outcome is unconfirmed; no duplicate build started", {
        cause: error,
      });
    throw error;
  }
  const { receipt } = await verifiedProof(owned.root, owned.id, owned.binding.approvalToken);
  await verifyReplayBundle(paths.original, receipt, owned.binding.request, ports.verifyBundle);
  await sealCurrentProducer(control, prior, receipt);
}
const isExactJob = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function verifyReplayBundle(app, receipt, request, verifyBundle) {
  assertSameJson(receipt.request, request, "Sealed release does not match expected input");
  assertSameJson(await verifyBundle(app, request), receipt.original, "Sealed signed app changed");
}

async function readSealedProducer(producer, request, ports) {
  const { owned, archive, ephemeralExtract } = producer;
  const sealedToken = owned.binding.approvalToken;
  assertSameJson(owned.binding.request, request, "Sealed release does not match expected input");
  const paths = attemptPaths(owned.root, owned.id, sealedToken);
  if (await (ports.readCanonicalReplay ?? readCanonicalReplay)(sealedToken, request, archive)) {
    return {
      id: owned.id,
      state: "reused-published-release",
      status: 0,
      approvalToken: sealedToken,
      sourceRevision: request.nextRevision,
      releaseVersion: request.nextVersion,
    };
  }
  await ports.verifyAttempt(owned.root, owned);
  const { receipt } = await verifiedProof(owned.root, owned.id, sealedToken);
  assertSameJson(receipt.archive, archive, "Sealed release archive changed");
  await verifyReplayBundle(paths.original, receipt, request, ports.verifyBundle);
  let scratchApp = null;
  if (!ephemeralExtract) {
    try {
      const observed = await snapshotOwnedVerificationBundle(paths.scratchApp);
      if (!exactScratch(observed, receipt.verifiedScratch))
        throw Error("Sealed verification extract changed");
      scratchApp = paths.scratchApp;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return {
    id: owned.id,
    state: "reused-verified-receipt",
    signedApp: paths.original,
    zipPath: paths.zip,
    receipt: paths.receipt,
    approvalToken: sealedToken,
    status: 0,
    scratchApp,
  };
}

async function readCanonicalReplay(sealedToken, request, archive) {
  const updaterRoot = path.join(await fs.realpath(os.userInfo().homedir), ".paseo-installed");
  let approved;
  try {
    approved = await readPrivateProof(path.join(updaterRoot, "approved-update.json"));
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  const expected = {
    schemaVersion: 1,
    approved: true,
    bundleId: "sh.paseo.local",
    teamId: "3S673N48Y4",
    candidateDigest: archive.sha256,
    zipSha512: archive.sha512,
  };
  if (approved.capability?.token !== sealedToken) return false;
  if (
    !Object.keys(expected).every((key) => approved[key] === expected[key]) ||
    approved.capability.nextRevision !== request.nextRevision ||
    approved.capability.oldRevision !== request.predecessorRevision ||
    approved.capability.nextVersion !== request.nextVersion
  )
    throw Error("Published approval does not bind the sealed release");
  const canonical = await resolveInstalledVersionArchive({
    updaterRoot,
    expected: {
      token: sealedToken,
      revision: request.nextRevision,
      version: request.nextVersion,
      sha256: archive.sha256,
      sha512: archive.sha512,
    },
  });
  if (canonical.storage !== "versioned")
    throw Error("Sealed publication must be under the versioned archive");
  await canonical.assertReferenceUnchanged();
  assertSameJson(
    approved,
    await readPrivateProof(path.join(updaterRoot, "approved-update.json")),
    "Published approval changed before replay",
  );
  return true;
}

async function readPrivateProof(file) {
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const current = await handle.stat();
    const pathStat = await fs.lstat(file);
    if (
      !current.isFile() ||
      current.nlink !== 1 ||
      current.uid !== process.getuid() ||
      (current.mode & 0o777) !== 0o600 ||
      current.size > 16 * 1024 ||
      current.dev !== pathStat.dev ||
      current.ino !== pathStat.ino ||
      (await fs.realpath(file)) !== file
    )
      throw Error("Untrusted managed release proof");
    return JSON.parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

function assertReviewEvidence(receipt, attemptId, expectedToken) {
  assertRequest(receipt.request);
  if (
    receipt.schemaVersion !== 1 ||
    receipt.id !== attemptId ||
    receipt.artifact?.token !== expectedToken ||
    receipt.artifact?.nextRevision !== receipt.request.nextRevision ||
    receipt.artifact?.nextVersion !== receipt.request.nextVersion ||
    receipt.artifact?.candidateDigest !== receipt.archive?.sha256 ||
    receipt.signed !== true ||
    receipt.registered !== false ||
    receipt.detected !== false ||
    receipt.applied !== false ||
    receipt.windowlessOriginal !== true ||
    receipt.windowlessExtracted !== true ||
    !Number.isSafeInteger(receipt.identicalPhysicalRecords) ||
    receipt.identicalPhysicalRecords < 2
  )
    throw Error("Managed release receipt does not bind the exact unregistered offer");
}

function exactScratch(observed, expected) {
  return (
    observed.treeDigest === expected?.treeDigest &&
    JSON.stringify(observed.bundleIdentity) === JSON.stringify(expected?.bundleIdentity)
  );
}

async function verifiedProof(root, attemptId, expectedToken) {
  const paths = attemptPaths(root, attemptId, expectedToken);
  const receipt = await readPrivateProof(paths.receipt);
  assertReviewEvidence(receipt, attemptId, expectedToken);
  const { archive, identity: zipIdentity } = await readReleaseArchiveProof(paths.zip);
  assertSameJson(archive, receipt.archive, "Exact prepared archive changed before review");
  if (receipt.archiveIdentity)
    assertSameJson(
      zipIdentity,
      receipt.archiveIdentity,
      "Exact prepared archive inode changed before review",
    );
  return { paths, receipt, archive, zipIdentity };
}

function spoolPath(updaterRoot, expectedToken) {
  return path.join(updaterRoot, verificationSpool, expectedToken);
}

// Separate exact-scope stage. No install, approval or offer publication. This
// accepts only a fresh, measured managed attempt, never a caller-selected path
// or historical extraction. Same-volume rename avoids duplicating a large app.
/** Bind the verification spool to the measured attempt, never to a caller-written directory. */
export async function prepareManagedAttemptVerificationRoot({ root, attemptId, expectedToken }) {
  const { paths } = await verifiedProof(root, attemptId, expectedToken);
  const owned = await readPrivateProof(path.join(paths.attempt, "producer-ownership.json"));
  if (owned?.binding?.approvalToken !== expectedToken)
    throw Error("Verification root requires the same owned producer token");
  await verifyManagedSigningAttempt(root, owned);
  const updaterRoot = path.join(paths.attempt, ".paseo-installed");
  try {
    await fs.mkdir(updaterRoot, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stat = await fs.lstat(updaterRoot, { bigint: true });
  const attempt = await fs.lstat(paths.attempt, { bigint: true });
  if (
    !stat.isDirectory() ||
    stat.uid !== BigInt(process.getuid()) ||
    (stat.mode & 0o777n) !== 0o700n ||
    stat.dev !== attempt.dev ||
    (await fs.realpath(updaterRoot)) !== updaterRoot
  )
    throw Error("Untrusted attempt-owned verification directory");
  return { root: updaterRoot, identity: { dev: String(stat.dev), ino: String(stat.ino) } };
}

function requireManagedVerificationLayout(paths, receipt, updaterRoot) {
  if (
    receipt.scratchLayout !== undefined &&
    (receipt.scratchLayout !== "owned-attempt-v1" ||
      updaterRoot !== path.join(paths.attempt, ".paseo-installed"))
  )
    throw Error("Managed release proof requires verification inside the exact owned attempt");
}

export async function enrollManagedVerificationExtract({
  root,
  updaterRoot,
  attemptId,
  expectedToken,
}) {
  const verificationRoot =
    updaterRoot === undefined
      ? await prepareManagedAttemptVerificationRoot({ root, attemptId, expectedToken })
      : null;
  updaterRoot ??= verificationRoot.root;
  const { paths, receipt, archive, zipIdentity } = await verifiedProof(
    root,
    attemptId,
    expectedToken,
  );
  requireManagedVerificationLayout(paths, receipt, updaterRoot);
  if (receipt.verificationExtractPolicy === "ephemeral")
    throw Error("This attempt explicitly did not retain a downstream verification extract");
  const observed = await snapshotOwnedVerificationBundle(paths.scratchApp);
  if (!exactScratch(observed, receipt.verifiedScratch))
    throw Error("Exact verified scratch extraction changed before enrollment");
  const updaterStat = await fs.lstat(updaterRoot, { bigint: true });
  if (String(updaterStat.dev) !== observed.bundleIdentity.dev)
    throw Error("Verified scratch must share the retention spool filesystem");
  const ownership = await withOwnedVerificationExtraction(
    {
      updaterRoot,
      artifact: receipt.artifact,
    },
    async ({ extracted, expected }) => {
      const target = path.join(extracted, "Neko Agent.app");
      if (!exactScratch(await snapshotOwnedVerificationBundle(paths.scratchApp), observed))
        throw Error("Verified scratch changed before the exact move");
      await fs.rename(paths.scratchApp, target);
      if (!exactScratch(await snapshotOwnedVerificationBundle(target), observed))
        throw Error("Verified scratch changed while moving");
      assertSameJson(
        await readReleaseArchiveProof(paths.zip),
        { archive, identity: zipIdentity },
        "Exact prepared archive changed while enrolling",
      );
      return { ...expected, archiveParityVerified: true };
    },
  );
  return {
    state: "enrolled-not-registered",
    status: 0,
    id: attemptId,
    approvalToken: expectedToken,
    candidateDigest: ownership.candidateDigest,
    ...(verificationRoot ? { verificationRoot } : {}),
  };
}

// Read-only independent preflight input. Caller must still compare installed
// predecessor/daemon, revalidate both signatures and authorize the exact offer.
export async function managedReviewInputs({ root, updaterRoot, attemptId, expectedToken }) {
  const { paths, receipt, archive, zipIdentity } = await verifiedProof(
    root,
    attemptId,
    expectedToken,
  );
  requireManagedVerificationLayout(paths, receipt, updaterRoot);
  if (receipt.verificationExtractPolicy === "ephemeral")
    throw Error("This attempt explicitly did not retain a downstream verification extract");
  const spool = spoolPath(updaterRoot, expectedToken);
  const extractedApp = path.join(spool, "extracted", "Neko Agent.app");
  const owner = await readPrivateProof(path.join(spool, "owned-extract.json"));
  if (
    owner.schemaVersion !== 1 ||
    owner.kind !== "verification-extract" ||
    owner.archiveParityVerified !== true ||
    owner.token !== expectedToken ||
    owner.candidateDigest !== archive.sha256 ||
    owner.nextRevision !== receipt.request.nextRevision ||
    owner.nextVersion !== receipt.request.nextVersion ||
    !exactScratch(owner, receipt.verifiedScratch)
  )
    throw Error("Exact managed extraction ownership proof changed");
  if (!exactScratch(await snapshotOwnedVerificationBundle(extractedApp), receipt.verifiedScratch))
    throw Error("Exact managed extraction changed before review");
  return {
    signedApp: paths.original,
    extractedApp,
    zipPath: paths.zip,
    // Only new producer receipts bind an inode before independent review.
    // Historical review remains supported but is not a promotion witness.
    ...(receipt.archiveIdentity ? { zipIdentity } : {}),
    producerProofPath: paths.receipt,
    sourceRevision: receipt.request.nextRevision,
    ...receipt.request,
    approvalToken: expectedToken,
    zipSha256: archive.sha256,
    zipSha512: archive.sha512,
    asarSha256: receipt.original.asarSha256,
    bytes: archive.bytes,
  };
}

function overlaps(left, right) {
  const childOf = (parent, child) => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
    );
  };
  return childOf(left, right) || childOf(right, left);
}

function verificationConflictsWithProducer(root, updaterRoot, attemptId, expectedToken) {
  return (
    overlaps(root, updaterRoot) &&
    updaterRoot !==
      path.join(attemptPaths(root, attemptId, expectedToken).attempt, ".paseo-installed")
  );
}

async function pinnedDeploymentTarget(
  root,
  updaterRoot,
  attemptId,
  expectedToken,
  deploymentTarget,
) {
  const {
    root: deploymentRoot,
    identity: deploymentIdentity,
    volumeIdentity,
  } = deploymentTarget ?? {};
  if (
    typeof deploymentRoot !== "string" ||
    !path.isAbsolute(deploymentRoot) ||
    path.normalize(deploymentRoot) !== deploymentRoot ||
    typeof volumeIdentity !== "string" ||
    !volumeIdentity ||
    volumeIdentity.length > 256 ||
    !/^\d+$/.test(deploymentIdentity?.dev ?? "") ||
    !/^\d+$/.test(deploymentIdentity?.ino ?? "") ||
    overlaps(root, deploymentRoot) ||
    verificationConflictsWithProducer(root, updaterRoot, attemptId, expectedToken) ||
    (deploymentRoot !== updaterRoot && overlaps(updaterRoot, deploymentRoot))
  )
    throw Error(
      "Deployment storage must be pinned, producer-disjoint, and not partially overlap updater state",
    );

  // The normal deployment base is the physical private updater root. The
  // promoter controls every relative component beneath versions; staging does
  // not receive, inspect, or mutate pointers, approvals, or active handoffs.
  if (deploymentRoot === updaterRoot && (await fs.realpath(updaterRoot)) !== updaterRoot)
    throw Error("Version staging requires the physical updater root");
  return { deploymentRoot, deploymentIdentity, volumeIdentity };
}

/** Archive-storage stage only. Neither a CLI nor a source of update authority. */
export async function stageManagedReleaseArchive(
  { root, updaterRoot, attemptId, expectedToken, deploymentTarget },
  { verifyMountedVolume } = {},
) {
  if (typeof verifyMountedVolume !== "function")
    throw Error("Deployment storage requires a trusted mounted-volume preflight");
  const { deploymentRoot, deploymentIdentity, volumeIdentity } = await pinnedDeploymentTarget(
    root,
    updaterRoot,
    attemptId,
    expectedToken,
    deploymentTarget,
  );

  async function preflight() {
    const observed = await verifyMountedVolume({ deploymentRoot, volumeIdentity });
    if (
      observed?.deploymentRoot !== deploymentRoot ||
      observed.volumeIdentity !== volumeIdentity ||
      observed.deploymentIdentity?.dev !== deploymentIdentity.dev ||
      observed.deploymentIdentity?.ino !== deploymentIdentity.ino
    )
      throw Error("Deployment volume or directory identity changed");
  }
  await preflight();
  const input = await managedReviewInputs({ root, updaterRoot, attemptId, expectedToken });
  if (!input.zipIdentity) throw Error("Current producer archive ownership is required for staging");
  const { attempt } = attemptPaths(root, attemptId, expectedToken);
  if (updaterRoot === path.join(attempt, ".paseo-installed"))
    await inspectManagedAttemptRetirementReadiness(attempt);
  await preflight();
  const receipt = await promoteInstalledVersionArchive({
    deploymentRoot,
    deploymentIdentity,
    sourceFile: input.zipPath,
    sourceIdentity: input.zipIdentity,
    artifact: {
      version: input.nextVersion,
      build: input.buildVersion,
      token: input.approvalToken,
      revision: input.sourceRevision,
      sha256: input.zipSha256,
      sha512: input.zipSha512,
      bytes: input.bytes,
    },
  });
  // An abandoned receipt stays unoffered if the storage changes while staging.
  await preflight();
  return { state: "archive-staged-not-offered", receipt };
}

// Proposal assembly must reuse the producer token and exact signed archive.
export function assertOfferUsesManagedInputs(offer, inputs) {
  const capability = offer?.capability;
  if (
    !capability ||
    capability.token !== inputs.approvalToken ||
    capability.nextRevision !== inputs.sourceRevision ||
    capability.nextVersion !== inputs.nextVersion ||
    capability.oldRevision !== inputs.predecessorRevision ||
    offer.candidateDigest !== inputs.zipSha256 ||
    offer.zipSha512 !== inputs.zipSha512
  )
    throw Error("Offer does not use the exact managed producer inputs");
}

async function main([action, first, second, third, ...extra]) {
  if (action === "retain-failed-original-smoke" && first && !second) {
    console.log(JSON.stringify(await retainRejectedOriginalSmoke({root:rootOfScript,attemptId:first})));
    return;
  }

  const commands = {
    "enroll-extract": enrollManagedVerificationExtract,
    "review-inputs": managedReviewInputs,
  };
  const ephemeralExtract =
    action === "prepare" && extra.length === 1 && extra[0] === "--ephemeral-extract";
  const legacyInternal = third === "--legacy-internal";
  const attemptOwned = Object.hasOwn(commands, action) && !legacyInternal;
  if (
    (!ephemeralExtract && extra.length) ||
    (Object.hasOwn(commands, action) && third && third !== "--attempt-owned" && !legacyInternal) ||
    !first ||
    !second ||
    !["prepare", ...Object.keys(commands)].includes(action)
  )
    throw Error(
      "Use prepare RELEASE_VERSION BUILD_VERSION PREDECESSOR | (enroll-extract | review-inputs) ATTEMPT_ID TOKEN [--legacy-internal]",
    );
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw Error("Managed local desktop releases require Apple silicon macOS");
  const root = rootOfScript;
  let result;
  if (action === "prepare") {
    result = await prepareManagedLocalRelease({
      root,
      releaseVersion: first,
      buildVersion: second,
      predecessorRevision: third,
      ephemeralExtract,
    });
  } else {
    const input = { root, attemptId: first, expectedToken: second };
    if (attemptOwned && action === "enroll-extract") {
      result = await enrollManagedVerificationExtract(input);
    } else {
      const updaterRoot = attemptOwned
        ? path.join(attemptPaths(root, first, second).attempt, ".paseo-installed")
        : path.join(await fs.realpath(os.homedir()), ".paseo-installed");
      result = await commands[action]({ ...input, updaterRoot });
    }
  }
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.status ?? 0;
}
async function dispatch(args) {
  if (args[0] !== "retain-interrupted-signing") return main(args);
  if (args.length !== 3)
    throw Error("Use retain-interrupted-signing ATTEMPT_ID BUILD_VERSION");
  const [, attemptId, buildVersion] = args;
  console.log(JSON.stringify(
    await retainInterruptedSigningAttempt({ root: rootOfScript, attemptId, buildVersion }),
  ));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  dispatch(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
