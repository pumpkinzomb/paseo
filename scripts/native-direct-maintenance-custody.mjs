// Native operator only. Never changes approved-update, skips Apply, and reads
// trust exclusively from the fixed signed live runtime and released journal.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { completeReviewedDirectMaintenance } from "./direct-maintenance-release-flow.mjs";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify, isDeepStrictEqual as equal } from "node:util";
import { adoptFinalizedDirectMaintenanceArchive } from "./direct-maintenance-archive-custody.mjs";
import { withLocalReleaseProducer } from "./local-release-producer-guard.mjs";
import { attemptInUse } from "./local-signing-attempts.mjs";
import {
  enrollManagedVerificationExtract,
  managedReviewInputs,
} from "./prepare-managed-local-release.mjs";
import { verifyLocalBundle, verifyPhysicalBundleParity } from "./local-release-verification.mjs";
import {
  retirePublishedReleaseScratch,
  sealPublishedReleaseScratchRetirement,
} from "./published-release-scratch.mjs";
import {
  assertInstalledVersionArchiveLease,
  withInstalledVersionArchiveLease,
} from "../packages/server/src/server/installed-version-archive-lease.ts";
import {
  resolveInstalledVersionArchive,
  verifyVersionArchivePayload,
} from "../packages/server/src/server/installed-version-archive-reader.ts";

const execute = promisify(execFile);
const stat = (name) => fs.lstat(name, { bigint: true });
const key = ({ dev, ino, mode, uid, mtimeNs, ctimeNs, size }) => [
  dev,
  ino,
  mode,
  uid,
  mtimeNs,
  ctimeNs,
  size,
];
const required = (condition, message) => {
  if (!condition) throw Error(message);
};
const fields = ["home", "uid", "pid", "startedAt", "serverId", "listen", "version"];
const sameInstance = (a, b) => !!a && !!b && fields.every((k) => a[k] === b[k]);
const producerPrefix = path.join(".lab", "developer-id-attempts");
const operatorRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
async function loadExactAuthority(expectedDigests) {
  const root = path.join(operatorRoot, "packages", "server", "dist", "server", "server");
  for (const [name, hash] of [
    ["daemon-instance.js", expectedDigests?.daemon],
    ["installed-update-finalization.js", expectedDigests?.finalization],
  ]) {
    const file = path.join(root, name);
    required(
      /^[a-f0-9]{64}$/.test(hash ?? "") &&
        (await fs.realpath(file)) === file &&
        createHash("sha256")
          .update(await fs.readFile(file))
          .digest("hex") === hash,
      "Pinned direct maintenance authority module changed",
    );
  }
  return import(pathToFileURL(path.join(root, "daemon-instance.js")));
}

/**
 * Trusted runner invokes this at the end of exact reviewed direct maintenance,
 * after normal reopen and official finalization. Managed extraction must have
 * been enrolled before Apply; the signed transaction alone cannot authorize
 * another producer or a legacy scratch tree. No automatic retry of Apply.
 */
export async function settleNativeDirectMaintenanceCustody(binding) {
  if (process.platform !== "darwin") throw Error("Native maintenance requires macOS");
  const home = await fs.realpath(os.homedir());
  const deploymentRoot = path.join(home, ".paseo-installed");
  const installed = path.join(home, "Documents", "Paseo", "Paseo.app");
  const asar = path.join(installed, "Contents", "Resources", "app.asar");
  const cli = path.join(installed, "Contents", "Resources", "bin", "paseo");
  const {
    artifact,
    producerRoot,
    attemptId,
    predecessorRevision,
    archiveIdentity,
    archiveOnly = false,
    planSha256,
  } = binding;
  required(
    path.isAbsolute(producerRoot) &&
      path.normalize(producerRoot) === producerRoot &&
      /^attempt-[A-Za-z0-9]{6}$/.test(attemptId) &&
      /^[a-f0-9]{40}$/.test(predecessorRevision) &&
      /^[a-f0-9]{32}$/.test(artifact?.token),
    "Invalid exact direct maintenance producer binding",
  );
  const successor = binding.historicalSuccessor;
  if (successor && archiveOnly) throw Error("Historical custody cannot adopt or rewrite any ZIP");
  const assertHistoricalVolume = successor
    ? await pinHistoricalVolume(binding.historicalVolume, producerRoot, archiveIdentity)
    : null;
  const runningArtifact = successor ?? artifact;
  const runningPredecessor = successor?.predecessorRevision ?? predecessorRevision;
  const attempt = path.join(producerRoot, producerPrefix, attemptId);
  const verificationRoot = path.join(attempt, ".paseo-installed");
  const {
    readFinalizedInstalledHandoff,
    readReleasedDirectMaintenanceArchiveAuthority,
    withInstalledVersionRetirementFence,
    readDaemonInstance,
  } = await loadExactAuthority(binding.authorityDigests);

  let installedPin;
  const verifyCurrent = async () => {
    const snapshot = [key(await stat(installed)), key(await stat(asar))];
    if (!installedPin) {
      installedPin = {
        snapshot,
        signed: await verifyLocalBundle(installed, {
          nextRevision: runningArtifact.revision,
          nextVersion: runningArtifact.version,
          buildVersion: runningArtifact.build,
          predecessorRevision: runningPredecessor,
        }),
      };
    }
    required(
      equal(snapshot, installedPin.snapshot) &&
        equal(snapshot, [key(await stat(installed)), key(await stat(asar))]),
      "Signed installed app changed during direct custody",
    );
  };
  // Normalize the lock/status tuple against the currently finalized instance.
  const readLive = async (expected) => {
    await verifyCurrent();
    const actual = await readDaemonInstance(expected.home);
    const reply = JSON.parse(
      (
        await execute(cli, ["daemon", "status", "--home", expected.home, "--json"], {
          timeout: 15000,
          maxBuffer: 1024 * 1024,
          env: {
            HOME: home,
            PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
            LANG: "en_US.UTF-8",
          },
        })
      ).stdout,
    );
    const after = await readDaemonInstance(expected.home);
    required(
      !!actual &&
        !!after &&
        ["uid", "pid", "startedAt"].every((k) => actual[k] === after[k]) &&
        ["uid", "pid", "startedAt"].every((k) => actual[k] === expected[k]) &&
        reply.localDaemon === "running" &&
        reply.daemonVersion === expected.version &&
        ["pid", "startedAt", "serverId", "listen"].every((k) => reply[k] === expected[k]),
      "Exact installed daemon changed during direct custody",
    );
    return expected;
  };

  return withLocalReleaseProducer(async (producer) => {
    const retained = await readFinalizedInstalledHandoff(home);
    const { token, revision, version, sha256, sha512 } = runningArtifact;
    const liveProof = successor
      ? null
      : await readReleasedDirectMaintenanceArchiveAuthority(
          home,
          { token, revision, version, sha256, sha512 },
          () => readLive(retained.receipt.instance),
        );
    if (liveProof) {
      required(
        sameInstance(liveProof.receipt.instance, retained.receipt.instance) &&
          liveProof.planSha256 === planSha256 &&
          liveProof.candidate.asarSha256 === installedPin.signed.asarSha256,
        "Installed receipt or signed bundle changed before direct adoption",
      );
    } else {
      required(
        retained.receipt.token === token &&
          retained.receipt.revision === revision &&
          retained.receipt.instance.version === version &&
          token !== artifact.token &&
          runningPredecessor === artifact.revision,
        "Historical producer still lacks its exact finalized successor",
      );
      await readLive(retained.receipt.instance);
    }
    await producer.assertHeld();
    const approval = await readPrivateApproval(deploymentRoot);
    const expected = retained.receipt.instance;
    required(
      approval.capability.oldRevision === runningPredecessor &&
        approval.capability.token === token &&
        approval.candidateDigest === sha256 &&
        approval.zipSha512 === sha512,
      "Released direct plan differs from signed source",
    );
    const proof = {
      deploymentRoot,
      deploymentIdentity: liveProof?.deploymentIdentity,
      artifact,
      sourceFile: path.join(attempt, "candidate.zip"),
      sourceIdentity: archiveIdentity,
      maintenanceDigest: planSha256,
    };
    const historical = {
      token: artifact.token,
      nextRevision: artifact.revision,
      nextVersion: artifact.version,
      candidateDigest: artifact.sha256,
    };
    const result = await withInstalledVersionRetirementFence(
      {
        userHome: home,
        runningRevision: runningArtifact.revision,
        runningVersion: runningArtifact.version,
        requireCompletion: true,
        pendingApproval: {
          schemaVersion: 1,
          candidateDigest: approval.candidateDigest,
          capability: approval.capability,
        },
        readLive: () => readLive(expected),
        verifyCurrent,
      },
      async (authority) => {
        if (successor) proof.deploymentIdentity = authority.deploymentIdentity;
        let oldProof;
        const assertFinalized = async () => {
          await producer.assertHeld();
          await authority.assertCurrent();
          if (successor) {
            await assertHistoricalVolume();
            const observed = await authority.readDirectMaintenancePredecessor(historical);
            required(
              observed.planSha256 === planSha256 &&
                observed.approval.capability.oldRevision === predecessorRevision &&
                observed.approval.zipSha512 === artifact.sha512 &&
                (!oldProof || equal(observed, oldProof)),
              "Historical signed plan changed",
            );
            oldProof = observed;
          }
          return (
            equal(authority.deploymentIdentity, proof.deploymentIdentity) &&
            (!liveProof || authority.approvalDigest === liveProof.approvalIdentity.sha256) &&
            authority.current.token === token &&
            authority.current.nextRevision === revision &&
            authority.current.nextVersion === version &&
            authority.current.candidateDigest === sha256 &&
            authority.currentZipSha512 === sha512
          );
        };
        required(await assertFinalized(), "Exact adopted release is no longer installed");
        const op = { kind: successor ? "read" : "publish", token: artifact.token };
        return withInstalledVersionArchiveLease(
          {
            deploymentRoot,
            deploymentIdentity: proof.deploymentIdentity,
            operation: op,
            assertCurrent: assertFinalized,
          },
          async (lease) => {
            const assertHeld = () =>
              assertInstalledVersionArchiveLease(lease, {
                deploymentRoot,
                operation: op,
              });
            const adopt = () =>
              adoptFinalizedDirectMaintenanceArchive(proof, {
                assertFinalized,
                withAdoptionFence: (selected, _assert, run) => {
                  required(selected === artifact.token, "Adoption lease token changed");
                  return run(assertHeld);
                },
                verifyVersionArchivePayload,
                resolveInstalledVersionArchive,
              });
            const historicalCustody = successor
              ? await readHistoricalCanonicalCustody({ proof, successor, assertHeld })
              : null;
            const published = successor ? historicalCustody.published : await adopt();
            // Historical direct-only production may have no enrolled extract.
            // An archive-only repair never claims or removes its directories.
            if (archiveOnly === true)
              return {
                archive: published,
                scratch: { state: "retained-unenrolled" },
              };

            const resolved = await resolveInstalledVersionArchive({
              updaterRoot: deploymentRoot,
              deploymentIdentity: proof.deploymentIdentity,
              expected: artifact,
            });
            required(
              resolved.storage === "versioned" &&
                equal(resolved.artifact, artifact) &&
                equal(resolved.archiveIdentity, published.archiveIdentity),
              "Adopted archive changed before scratch retirement",
            );
            const refPath = path.join(
              deploymentRoot,
              "version-references-v1",
              artifact.token + ".json",
            );
            const payloads = [
              resolved.directory,
              published.canonicalPath,
              path.join(resolved.directory, "owner-v1.json"),
              refPath,
            ];
            const stamps = await readPayloadStamps(payloads);
            const assertPublished = async () => {
              await assertHeld();
              await historicalCustody?.assertSuccessorArchive();
              await resolved.assertReferenceUnchanged();
              const ref = await stat(refPath);
              required(
                String(ref.dev) === published.reference.dev &&
                  String(ref.ino) === published.reference.ino &&
                  equal(await readPayloadStamps(payloads), stamps),
                "Adopted archive or reference changed before scratch retirement",
              );
              return published;
            };
            try {
              if (successor)
                await enrollExactHistoricalProducer({
                  producerRoot,
                  attempt,
                  attemptId,
                  artifact,
                  archiveIdentity,
                  verificationRoot,
                  proofDigest: binding.producerProofSha256,
                  assertPublished,
                });
              const scratch = await retirePublishedReleaseScratch(
                {
                  producerRoot,
                  attemptId,
                  artifact,
                  deploymentRoot,
                  verificationRoot,
                },
                {
                  withLease: async (run) => run(),
                  assertPublished,
                  async verifyProducer() {
                    const inputs = await managedReviewInputs({
                      root: producerRoot,
                      updaterRoot: verificationRoot,
                      attemptId,
                      expectedToken: artifact.token,
                    });
                    const original = await verifyLocalBundle(inputs.signedApp, inputs);
                    const extracted = await verifyLocalBundle(inputs.extractedApp, inputs);
                    required(
                      equal(original, extracted) &&
                        (successor
                          ? original.asarSha256 === oldProof?.candidate.asarSha256 &&
                            equal(inputs.zipIdentity, archiveIdentity)
                          : equal(original, installedPin.signed)) &&
                        (await verifyPhysicalBundleParity(inputs.signedApp, inputs.extractedApp)) >=
                          2,
                      "Signed direct managed producer no longer matches reviewed installed bundle",
                    );
                    return [inputs.extractedApp, inputs.signedApp, inputs.zipPath];
                  },
                  inUse: attemptInUse,
                  async sealRetirement(witness) {
                    await assertPublished();
                    return sealPublishedReleaseScratchRetirement(deploymentRoot, witness);
                  },
                },
              );
              return { archive: published, scratch };
            } catch (error) {
              return {
                archive: published,
                scratch: {
                  state: "retained-for-exact-retry",
                  reason:
                    error instanceof Error
                      ? error.message
                      : "Direct maintenance scratch cleanup unconfirmed",
                },
              };
            }
          },
        );
      },
    );
    required(result, "Official released direct maintenance fence unavailable");
    return result;
  });
}
async function pinHistoricalVolume(volume, producerRoot, archiveIdentity) {
  const { mount, volumeUuid } = volume ?? {};
  const uuid = /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/;
  required(
    typeof mount === "string" &&
      path.dirname(mount) === "/Volumes" &&
      typeof volumeUuid === "string" &&
      uuid.test(volumeUuid) &&
      producerRoot.startsWith(mount + path.sep) &&
      (await fs.realpath(producerRoot)) === producerRoot,
    "Historical producer mount is not exact",
  );
  const info = await stat(mount);
  const { stdout } = await execute("/usr/sbin/diskutil", ["info", "-plist", mount], {
    timeout: 5000,
    maxBuffer: 65536,
  });
  required(
    info.isDirectory() &&
      String(info.dev) === archiveIdentity?.dev &&
      stdout.match(/<key>VolumeUUID<\/key>\s*<string>([0-9A-F-]+)<\/string>/)?.[1] === volumeUuid,
    "Historical producer volume changed",
  );
  return async () => {
    const current = await stat(mount);
    required(
      current.dev === info.dev && current.ino === info.ino && (await fs.realpath(mount)) === mount,
      "Historical producer mount changed",
    );
  };
}

async function readPayloadStamps(payloads) {
  const stamps = [];
  for (const file of payloads) stamps.push(key(await stat(file)));
  return stamps;
}
export async function readHistoricalCanonicalCustody({ proof, successor, assertHeld }) {
  const { deploymentRoot, deploymentIdentity, artifact, maintenanceDigest } = proof;
  const read = async (expected) => {
    const result = await resolveInstalledVersionArchive({
      updaterRoot: deploymentRoot,
      deploymentIdentity,
      expected,
    });
    required(
      result.storage === "versioned" && equal(result.artifact, expected),
      "Historical custody requires verified official successor/prior ZIP",
    );
    return result;
  };
  const { predecessorRevision: _, ...currentArtifact } = successor;
  const current = await read(currentArtifact);
  const successorPayloads = ["candidate.zip", "owner-v1.json"].map((file) =>
    path.join(current.directory, file),
  );
  const successorStamps = await readPayloadStamps(successorPayloads);
  const assertSuccessorArchive = async () => {
    await current.assertReferenceUnchanged();
    required(
      equal(await readPayloadStamps(successorPayloads), successorStamps),
      "Exact finalized successor archive changed",
    );
  };
  const old = await read(artifact);
  const ref = path.join(deploymentRoot, "version-references-v1", artifact.token + ".json");
  const before = await stat(ref);
  const refDigest = createHash("sha256")
    .update(await fs.readFile(ref))
    .digest("hex");
  await assertHeld();
  await current.assertReferenceUnchanged();
  await old.assertReferenceUnchanged();
  required(equal(key(before), key(await stat(ref))), "Historical canonical reference changed");
  return {
    assertSuccessorArchive,
    published: {
      artifact,
      deploymentIdentity,
      archiveIdentity: old.archiveIdentity,
      canonicalPath: path.join(old.directory, "candidate.zip"),
      reference: { dev: String(before.dev), ino: String(before.ino), sha256: refDigest },
      review: maintenanceDigest,
    },
  };
}
const absent = async (file) => {
  try {
    await stat(file);
    return false;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
};
async function enrollExactHistoricalProducer({
  producerRoot,
  attempt,
  attemptId,
  artifact,
  archiveIdentity,
  verificationRoot,
  proofDigest,
  assertPublished,
}) {
  if (await absent(attempt)) return; // Only the existing durable custody routine can resolve a retry.
  const proofPath = path.join(attempt, "managed-release-proof.json");
  const source = await stat(path.join(attempt, "candidate.zip"));
  required(
    /^[a-f0-9]{64}$/.test(proofDigest ?? "") &&
      equal({ dev: String(source.dev), ino: String(source.ino) }, archiveIdentity) &&
      (await fs.realpath(proofPath)) === proofPath &&
      createHash("sha256")
        .update(await fs.readFile(proofPath))
        .digest("hex") === proofDigest,
    "Historical producer has no exact approved enrollment proof",
  );
  const enrolled = path.join(
    verificationRoot,
    "retention-scratch-v1",
    artifact.token,
    "owned-extract.json",
  );
  if (await absent(enrolled)) {
    await assertPublished();
    if (await attemptInUse(attempt)) throw Error("Historical owned attempt is in use");
    await enrollManagedVerificationExtract({
      root: producerRoot,
      attemptId,
      expectedToken: artifact.token,
    });
  }
}

/**
 * Fixed direct-release launcher calls this instead of invoking Apply and open
 * separately. applyOnce is its existing independently pinned non-replayable
 * native executor (a function supplied in code, never packet data).
 */
export async function runReviewedDirectMaintenanceAndSettle(binding, applyOnce) {
  if (process.platform !== "darwin" || typeof applyOnce !== "function")
    throw Error("Exact native Apply launcher required");
  const home = await fs.realpath(os.homedir());
  const root = path.join(home, ".paseo-installed");
  const installed = path.join(home, "Documents", "Paseo", "Paseo.app");
  const { token, revision } = binding.artifact;
  const { planSha256 } = binding;
  const { readFinalizedInstalledHandoff } = await loadExactAuthority(binding.authorityDigests);
  return completeReviewedDirectMaintenance(
    { token, revision, planSha256 },
    {
      prepareOwnedArchive: () =>
        withLocalReleaseProducer(async (producer) => {
          const { artifact, producerRoot, attemptId, archiveIdentity } = binding;
          required(
            path.isAbsolute(producerRoot) &&
              path.normalize(producerRoot) === producerRoot &&
              /^attempt-[a-zA-Z0-9]{6}$/.test(attemptId) &&
              (await fs.realpath(producerRoot)) === producerRoot,
            "Exact direct producer checkout changed",
          );
          const updaterRoot = path.join(
            producerRoot,
            producerPrefix,
            attemptId,
            ".paseo-installed",
          );
          const proofPath = path.join(path.dirname(updaterRoot), "managed-release-proof.json");
          required(
            /^[a-f0-9]{64}$/.test(binding.producerProofSha256 ?? "") &&
              (await fs.realpath(proofPath)) === proofPath &&
              createHash("sha256")
                .update(await fs.readFile(proofPath))
                .digest("hex") === binding.producerProofSha256,
            "Reviewed direct producer proof changed before enrollment",
          );
          const options = { root: producerRoot, updaterRoot, attemptId, expectedToken: token };
          const enrollment = path.join(
            updaterRoot,
            "retention-scratch-v1",
            token,
            "owned-extract.json",
          );
          const sealed = await stat(enrollment).then(
            () => true,
            (error) => {
              if (error?.code === "ENOENT") return false;
              throw error;
            },
          );
          await producer.assertHeld();
          if (!sealed)
            await enrollManagedVerificationExtract({
              root: producerRoot,
              attemptId,
              expectedToken: token,
            });
          const review = await managedReviewInputs(options);
          required(
            review.sourceRevision === artifact.revision &&
              review.nextVersion === artifact.version &&
              review.buildVersion === artifact.build &&
              review.zipSha256 === artifact.sha256 &&
              review.zipSha512 === artifact.sha512 &&
              review.bytes === artifact.bytes &&
              equal(review.zipIdentity, archiveIdentity),
            "Exact direct managed archive changed before Apply",
          );
          await producer.assertHeld();
        }),
      applyOnce,
      async reopenInstalled() {
        await execute("/usr/bin/open", [installed], { timeout: 15000 });
      },
      async waitForFinalized() {
        const end = Date.now() + 120000;
        while (Date.now() < end) {
          // The authoritative .44 reader still validates the retained pointer;
          // the later settlement additionally validates exact live daemon,
          // released signed plan and both approved ZIP hashes.
          try {
            const applied = await readFinalizedInstalledHandoff(home);
            if (applied.receipt.token === token && applied.receipt.revision === revision)
              return true;
          } catch (error) {
            if (
              error?.code !== "ENOENT" &&
              error?.constructor?.name !== "InstalledUpdateFinalizationBusy"
            )
              throw error;
          }
          const release = path.join(
            root,
            "maintenance-transactions-v1",
            token,
            "journal",
            "11-released.json",
          );
          if ((await fs.realpath(release)) !== release)
            throw Error("Direct release journal changed during normal reopen");
          await delay(1000);
        }
        return false;
      },
      settleFinalized: () => settleNativeDirectMaintenanceCustody(binding),
    },
  );
}

async function readPrivateApproval(root) {
  const file = path.join(root, "approved-update.json");
  const h = await fs.open(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const before = await h.stat({ bigint: true });
    required(
      before.isFile() &&
        before.uid === BigInt(process.getuid()) &&
        before.nlink === 1n &&
        (before.mode & 0o777n) === 0o600n &&
        before.size <= 65536n,
      "Invalid current maintenance approval",
    );
    const bytes = await h.readFile();
    required(equal(key(before), key(await stat(file))), "Current maintenance approval changed");
    return JSON.parse(bytes);
  } finally {
    await h.close();
  }
}
