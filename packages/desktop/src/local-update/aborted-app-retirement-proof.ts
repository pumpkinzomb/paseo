import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import {
  approvedMaintenanceCandidateSchema,
  installedMaintenancePlanSchema,
  maintenanceBundleSchema,
  maintenancePaths,
  maintenancePlanDigest,
  maintenancePrivateDirectory,
  maintenanceRecord,
  maintenanceReceiptSchema,
  type InstalledMaintenancePlan,
} from "./installed-maintenance.js";
import {
  assertArchivedOfflineRollbackTranscript,
  installedOfflineRollbackPlanSchema,
  offlineRollbackDigest,
  offlineRollbackPaths,
} from "./installed-offline-rollback.js";

import { isAtomicInterrupted0193Scope } from "./atomic-interrupted-recovery-scope.js";
import { readReviewedStrandedFile } from "./stranded-review-file.js";

const reviewSchema = z
  .object({
    schemaVersion: z.literal(1),
    purpose: z.enum([
      "review-stranded-corrected-0.16.15",
      "review-stranded-corrected-0.16.33",
      "review-stranded-corrected-0.19.3",
    ]),
    rewind: installedOfflineRollbackPlanSchema,
    corrected: approvedMaintenanceCandidateSchema,
    continuedBundle: maintenanceBundleSchema.optional(),
  })
  .strict();
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function assertArchivedReviewBinding(input: {
  scope: NonNullable<InstalledMaintenancePlan["stranded"]>;
  atomic: boolean;
  reviewFile: string;
  reviewBytes: string;
  review: z.infer<typeof reviewSchema>;
  released: InstalledMaintenancePlan;
  successor: InstalledMaintenancePlan;
}) {
  const { scope, atomic, reviewFile, reviewBytes, review, released, successor } = input;
  const { interruptedToken, interruptedDigest, reviewedRecovery } = scope;
  let expectedPurpose: typeof review.purpose = "review-stranded-corrected-0.16.15";
  if (atomic) expectedPurpose = "review-stranded-corrected-0.19.3";
  else if (review.rewind.interrupted.precommit?.finalized === true) {
    expectedPurpose = "review-stranded-corrected-0.16.33";
  }
  const resumed = path.basename(reviewFile) === "approved-resumed-review.json";
  if (
    review.purpose !== expectedPurpose ||
    resumed !== (review.continuedBundle !== undefined) ||
    (review.continuedBundle !== undefined &&
      (!atomic || review.continuedBundle.revision === review.rewind.recoveryBundle.revision)) ||
    (atomic && reviewBytes !== JSON.stringify(review)) ||
    review.rewind.token !== interruptedToken ||
    review.rewind.interruptedDigest !== interruptedDigest ||
    maintenancePlanDigest(review.rewind.interrupted) !== interruptedDigest ||
    hash(JSON.stringify(review)) !== reviewedRecovery ||
    !equal(released, successor) ||
    !equal(review.corrected, released.approval) ||
    !equal(released.candidate, review.continuedBundle ?? review.rewind.recoveryBundle) ||
    !equal(released.installed, review.rewind.interrupted.installed)
  )
    throw Error("Released successor does not bind the interrupted rollback transcript");
}

/** Called only for a later, released, exact applied successor in the current
 * finalized lineage. This is not an alternative active rewind verifier. */
export async function proveTerminalAbortedApp(
  userHome: string,
  released: InstalledMaintenancePlan,
) {
  const scope = released.stranded;
  if (!scope) return null;
  const { interruptedToken, reviewedRecovery } = scope;
  const paths = offlineRollbackPaths(userHome, interruptedToken);
  await maintenancePrivateDirectory(paths.catalog);
  await maintenancePrivateDirectory(paths.control);
  const atomic = isAtomicInterrupted0193Scope(scope);
  const { file: reviewFile, snapshot: reviewRecord } = await readReviewedStrandedFile(
    paths.control,
    atomic,
  );
  const review = reviewSchema.parse(JSON.parse(reviewRecord.bytes));
  const successorRecord = await maintenanceRecord(path.join(paths.control, "successor-plan.json"));
  const successor = installedMaintenancePlanSchema.parse(JSON.parse(successorRecord.bytes));
  assertArchivedReviewBinding({
    scope,
    atomic,
    reviewFile,
    reviewBytes: reviewRecord.bytes,
    review,
    released,
    successor,
  });
  await assertArchivedOfflineRollbackTranscript(
    userHome,
    review.rewind,
    offlineRollbackDigest(review.rewind),
  );
  const activationRecord = await maintenanceRecord(
    path.join(paths.control, "activation-switch-complete.json"),
  );
  const preimageRecord = await maintenanceRecord(
    path.join(paths.control, "activation-preimage.json"),
  );
  const intentRecord = await maintenanceRecord(
    path.join(paths.control, "activation-switch-intent.json"),
  );
  const intent = JSON.parse(intentRecord.bytes);
  const completion = JSON.parse(activationRecord.bytes);
  const marker = JSON.parse(completion.successor.bytes);
  const currentControl = maintenancePaths(userHome, released.approval.capability.token).control;
  const releaseRecord = await maintenanceRecord(path.join(currentControl, "release-intent.json"));
  const release = JSON.parse(releaseRecord.bytes);
  const readyRecord = await maintenanceRecord(path.join(currentControl, "ready.json"));
  const ready = JSON.parse(readyRecord.bytes);
  const finished = maintenanceReceiptSchema.parse(
    JSON.parse(
      (
        await maintenanceRecord(
          path.join(
            paths.p.root,
            "completed-daemon-updates-v1",
            released.approval.capability.token,
            "receipt.json",
          ),
        )
      ).bytes,
    ),
  );
  const digest = maintenancePlanDigest(released);
  const expectedMarker = {
    schemaVersion: 1,
    purpose: "installed-maintenance",
    planDigest: digest,
    candidateToken: released.approval.capability.token,
    candidateAsarSha256: released.candidate.asarSha256,
    sourceRevision: released.candidate.revision,
    home: released.approval.capability.original.home,
    serverId: released.approval.capability.original.serverId,
    teamId: released.approval.teamId,
  };
  const observedMarker = Object.fromEntries(
    Object.keys(expectedMarker).map((key) => [key, marker[key]]),
  );
  if (
    preimageRecord.bytes !== JSON.stringify(review.rewind.activation) ||
    !equal(intent, {
      schemaVersion: 1,
      reviewed: reviewedRecovery,
      previousSha256: hash(preimageRecord.bytes),
      successor: completion.successor,
    }) ||
    !equal(completion, {
      schemaVersion: 1,
      reviewed: reviewedRecovery,
      successor: intent.successor,
    }) ||
    !equal(observedMarker, expectedMarker) ||
    !equal(
      {
        schemaVersion: ready.schemaVersion,
        digest: ready.digest,
        candidate: ready.candidate,
        receipt: ready.receipt,
      },
      { schemaVersion: 1, digest, candidate: released.candidate, receipt: finished },
    ) ||
    !equal(
      { schemaVersion: release.schemaVersion, digest: release.digest, marker: release.marker },
      { schemaVersion: 1, digest, marker: completion.successor },
    )
  )
    throw Error("The exact successor activation/release is not finalized");
  return {
    digest: hash(
      JSON.stringify({
        schemaVersion: 1,
        purpose: "terminal-aborted-app",
        reviewRecord,
        successorRecord,
        activationRecord,
        preimageRecord,
        intentRecord,
        releaseRecord,
        readyRecord,
        finished,
        digest,
      }),
    ),
    token: interruptedToken,
    bundle: review.rewind.interrupted.candidate,
    teamId: review.rewind.interrupted.approval.teamId,
    inode: { dev: String(review.rewind.installed.dev), ino: String(review.rewind.installed.ino) },
  };
}
