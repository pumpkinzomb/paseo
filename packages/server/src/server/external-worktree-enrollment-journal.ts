import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  enrollExternalTaskWorktree,
  inspectEnrolledExternalTaskWorktree,
  inspectRetainedExternalTaskWorktree,
  readRetainedRootIdentity,
  type ExternalTaskEnrollmentInput,
  type ExternalTaskGitRunner,
} from "./external-task-worktree.js";
import {
  requirePinnedExternalTaskPlacement,
  type ExternalProjectPlacement,
  type ExternalProjectStorage,
  type PinnedExternalTaskPlacement,
} from "./project-worktree-volume.js";
import type { PersistedWorkspaceRecord } from "./workspace-registry.js";

const fixedBytes = 24 * 1024;
const id = /^[A-Za-z0-9_-]{1,160}$/;

export interface ExternalEnrollmentJournalInput {
  /** Private, host-controlled and previously initialized journal root. */
  journalRoot: string;
  workspaceId: string;
  projectId: string;
  ownerOrigin?: { kind: "authenticated-owner"; hostId: string };
  /** Canonical sealed donor identity expected by dependency preparation. */
  donor: { id: string; digest: string };
  enrollment: ExternalTaskEnrollmentInput;
}
interface JournalIntent {
  schemaVersion: 1;
  workspaceId: string;
  projectId: string;
  ownerOrigin?: { kind: "authenticated-owner"; hostId: string };
  donor: ExternalEnrollmentJournalInput["donor"];
  storage: ExternalProjectStorage;
  projectParent: string;
  repository: string;
  commonGitDir: string;
  slug: string;
  branch: string;
  baseCommit: string;
  ownershipNonce: string;
}
interface IntentFiles {
  intent: string;
  outcome: string;
  checkRoot(): Promise<void>;
}

function pinJournalInput(input: ExternalEnrollmentJournalInput): ExternalEnrollmentJournalInput {
  const originalPlacement = input.enrollment.placement;
  const storage = Object.freeze({ ...originalPlacement.profile });
  const relative = path.relative(storage.mount, input.journalRoot);
  if (!relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith("../")))
    throw Error("The external enrollment intent must be on the host's internal storage");
  return Object.freeze({
    ...input,
    donor: Object.freeze({ ...input.donor }),
    ...(input.ownerOrigin ? { ownerOrigin: Object.freeze({ ...input.ownerOrigin }) } : {}),
    enrollment: Object.freeze({
      ...input.enrollment,
      placement: Object.freeze({
        kind: "external" as const,
        profile: storage,
        assertCurrent: originalPlacement.assertCurrent.bind(originalPlacement),
      }),
    }),
  });
}

function expectedIntent(
  input: ExternalEnrollmentJournalInput,
  ownershipNonce: string,
): JournalIntent {
  const { workspaceId, projectId, donor, enrollment } = input;
  if (
    !id.test(workspaceId) ||
    !id.test(projectId) ||
    !id.test(donor.id) ||
    !/^[a-f0-9]{64}$/.test(donor.digest) ||
    (input.ownerOrigin !== undefined &&
      (input.ownerOrigin.kind !== "authenticated-owner" || !id.test(input.ownerOrigin.hostId)))
  )
    throw Error("Invalid journaled external enrollment identity");
  return {
    schemaVersion: 1,
    workspaceId,
    projectId,
    donor: { ...donor },
    ...(input.ownerOrigin ? { ownerOrigin: { ...input.ownerOrigin } } : {}),
    storage: { ...enrollment.placement.profile },
    projectParent: enrollment.projectParent,
    repository: enrollment.repository,
    commonGitDir: enrollment.commonGitDir,
    slug: enrollment.slug,
    branch: enrollment.branch,
    baseCommit: enrollment.baseCommit,
    ownershipNonce,
  };
}

async function journalFiles(root: string, workspaceId: string): Promise<IntentFiles> {
  const original = await lstat(root, { bigint: true });
  const checkRoot = async () => {
    const stat = await lstat(root, { bigint: true });
    if (
      !path.isAbsolute(root) ||
      (await realpath(root)) !== root ||
      !stat.isDirectory() ||
      stat.dev !== original.dev ||
      stat.ino !== original.ino ||
      stat.uid !== BigInt(process.getuid?.() ?? -1) ||
      (stat.mode & 0o777n) !== 0o700n
    )
      throw Error("External enrollment journal root is not private and physical");
  };
  await checkRoot();
  return {
    intent: path.join(root, workspaceId + ".intent.json"),
    outcome: path.join(root, workspaceId + ".enrolled.json"),
    checkRoot,
  };
}

async function readRecord(file: string): Promise<unknown | null> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
  if (!handle) return null;
  try {
    const before = await handle.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.uid !== BigInt(process.getuid?.() ?? -1) ||
      (before.mode & 0o777n) !== 0o600n ||
      before.size > BigInt(fixedBytes)
    )
      throw Error("External enrollment journal record is not trusted");
    const data = Buffer.alloc(fixedBytes + 1);
    let count = 0;
    while (count < data.length) {
      const read = await handle.read(data, count, data.length - count, count);
      count += read.bytesRead;
      if (read.bytesRead === 0) break;
    }
    const after = await handle.stat({ bigint: true });
    const atPath = await lstat(file, { bigint: true });
    if (
      count > fixedBytes ||
      BigInt(count) !== before.size ||
      before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs ||
      after.ino !== atPath.ino ||
      after.dev !== atPath.dev ||
      atPath.nlink !== 1n
    )
      throw Error("External enrollment journal record changed while reading");
    return JSON.parse(data.subarray(0, count).toString("utf8"));
  } finally {
    await handle.close();
  }
}

async function publishOnce(file: string, value: unknown, files: IntentFiles) {
  const data = JSON.stringify(value) + "\n";
  if (Buffer.byteLength(data) > fixedBytes)
    throw Error("External enrollment journal record too large");
  await files.checkRoot();
  const handle = await open(file, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST")
      throw Error("External enrollment intent already exists; inspect it without retrying");
    throw error;
  });
  try {
    await handle.writeFile(data, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await files.checkRoot();
  const parent = await open(path.dirname(file), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
  await files.checkRoot();
}

export interface ExternalEnrollmentJournalPorts {
  git: ExternalTaskGitRunner;
  /** Invokes trusted seal/content + same-device proof, not only folder stat. */
  attestDonor(input: ExternalEnrollmentJournalInput): Promise<void>;
}

/** Commit the selected identity before Git. A crash or detach after that
 * boundary is intentionally sticky: the same task can only be inspected,
 * never dispatched a second time or routed to the internal disk. */
export async function beginJournaledExternalEnrollment(
  input: ExternalEnrollmentJournalInput,
  ports: ExternalEnrollmentJournalPorts,
): Promise<PinnedExternalTaskPlacement> {
  input = pinJournalInput(input);
  const intent = expectedIntent(input, randomUUID());
  const files = await journalFiles(input.journalRoot, input.workspaceId);
  if ((await readRecord(files.outcome)) !== null)
    throw Error("External enrollment outcome already exists");
  await input.enrollment.placement.assertCurrent(input.enrollment.projectParent);
  await ports.attestDonor(input);
  await publishOnce(files.intent, intent, files);
  await ports.attestDonor(input);
  if (!isDeepStrictEqual(await readRecord(files.intent), intent))
    throw Error("The durable external enrollment intent changed");
  const binding = await enrollExternalTaskWorktree(
    { ...input.enrollment, ownershipNonce: intent.ownershipNonce },
    ports.git,
  );
  await ports.attestDonor(input);
  await publishOnce(files.outcome, await enrollmentOutcome(intent, binding), files);
  return binding;
}

/** Read-only resolution of uncertain/finished enrollment. No mutation and no
 * speculative unlock, removal, or new dispatch, even if nothing is present. */
export async function inspectJournaledExternalEnrollment(
  input: ExternalEnrollmentJournalInput,
  ports: ExternalEnrollmentJournalPorts,
): Promise<
  | { state: "not-started" }
  | { state: "pending" }
  | { state: "locked-recoverable" | "enrolled"; binding: PinnedExternalTaskPlacement }
> {
  input = pinJournalInput(input);

  const files = await journalFiles(input.journalRoot, input.workspaceId);
  const prior = await readRecord(files.intent);
  const outcome = await readRecord(files.outcome);
  if (prior === null && outcome === null) return { state: "not-started" };
  const nonce =
    prior && typeof prior === "object" && "ownershipNonce" in prior ? prior.ownershipNonce : null;
  if (typeof nonce !== "string" || !/^[0-9a-f-]{36}$/.test(nonce))
    throw Error("The external enrollment intent is different or missing");
  const intent = expectedIntent(input, nonce);

  if (!isDeepStrictEqual(prior, intent))
    throw Error("The external enrollment intent is different or missing");
  let binding: PinnedExternalTaskPlacement;
  try {
    await ports.attestDonor(input);
    binding = await inspectEnrolledExternalTaskWorktree(
      { ...input.enrollment, ownershipNonce: intent.ownershipNonce },
      ports.git,
    );
  } catch {
    return { state: "pending" };
  }
  await files.checkRoot();
  if (
    !isDeepStrictEqual(await readRecord(files.intent), prior) ||
    !isDeepStrictEqual(await readRecord(files.outcome), outcome)
  )
    throw Error("The external enrollment journal changed during inspection");
  if (outcome === null) return { state: "locked-recoverable", binding };
  if (!isDeepStrictEqual(outcome, await enrollmentOutcome(intent, binding)))
    throw Error("External enrollment outcome does not match the exact locked task");
  return { state: "enrolled", binding };
}

async function enrollmentOutcome(intent: JournalIntent, binding: PinnedExternalTaskPlacement) {
  return {
    schemaVersion: 1,
    intent,
    binding,
    ...(intent.ownerOrigin
      ? { rootIdentity: await readRetainedRootIdentity(binding.worktreeRoot) }
      : {}),
  };
}

/** Retention starts from the parent's durable native intent, not request data.
 * Rechecks nonce, exact registered checkout and original directory identity,
 * but intentionally does not require creation HEAD or a currently viable donor. */
export async function inspectJournaledExternalOwnerRetention(
  input: ExternalEnrollmentJournalInput,
  git: ExternalTaskGitRunner,
): Promise<PinnedExternalTaskPlacement> {
  input = pinJournalInput(input);
  if (!input.ownerOrigin) throw Error("External owner retention requires a durable owner origin");
  const files = await journalFiles(input.journalRoot, input.workspaceId);
  const prior = await readRecord(files.intent);
  if (
    !prior ||
    typeof prior !== "object" ||
    !("ownershipNonce" in prior) ||
    typeof prior.ownershipNonce !== "string" ||
    !/^[0-9a-f-]{36}$/.test(prior.ownershipNonce)
  ) {
    throw Error("External owner task intent is unavailable");
  }
  const intent = expectedIntent(input, prior.ownershipNonce);
  if (!isDeepStrictEqual(prior, intent))
    throw Error("External owner task retention identity changed");
  const outcome = await readRecord(files.outcome);
  const { placement, projectParent, slug } = input.enrollment;
  const binding = {
    storage: { ...placement.profile },
    projectParent,
    worktreeRoot: path.join(projectParent, slug),
  };
  const rootIdentity = await inspectRetainedExternalTaskWorktree(
    { ...input.enrollment, ownershipNonce: intent.ownershipNonce },
    git,
  );
  await files.checkRoot();
  if (
    !isDeepStrictEqual(outcome, { schemaVersion: 1, intent, binding, rootIdentity }) ||
    !isDeepStrictEqual(await readRecord(files.outcome), outcome) ||
    !isDeepStrictEqual(await readRecord(files.intent), intent)
  ) {
    throw Error("External owner task checkout or retention journal was replaced");
  }
  return binding;
}

/** Reconstruct an exact parked owner task from the native registry and private
 * receipt after restart. Wire requests supply neither paths nor creation refs. */
export async function readExternalOwnerRetentionEnrollment(
  journalRoot: string,
  record: PersistedWorkspaceRecord,
  requirePlacement: (
    binding: PinnedExternalTaskPlacement,
  ) => Promise<ExternalProjectPlacement> = requirePinnedExternalTaskPlacement,
): Promise<ExternalEnrollmentJournalInput> {
  const {
    externalTaskPlacement: binding,
    externalOwnerTaskOrigin: origin,
    externalDependencyDonor: donor,
  } = record;
  if (
    !binding ||
    !origin ||
    !donor ||
    !record.mainRepoRoot ||
    !record.branch ||
    !id.test(record.workspaceId)
  )
    throw Error("No exact owner retention provenance");
  const files = await journalFiles(journalRoot, record.workspaceId);
  const prior = await readRecord(files.intent);
  assertRetentionIntent(prior);
  const placement = await requirePlacement(binding);
  if (!record.projectId) throw Error("External enrollment requires a registered project");
  const input: ExternalEnrollmentJournalInput = {
    journalRoot,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    donor: { ...donor },
    ownerOrigin: { ...origin },
    enrollment: {
      placement,
      projectParent: binding.projectParent,
      repository: record.mainRepoRoot,
      commonGitDir: path.join(record.mainRepoRoot, ".git"),
      slug: path.basename(binding.worktreeRoot),
      branch: record.branch,
      baseCommit: prior.baseCommit,
    },
  };
  const expected = expectedIntent(input, prior.ownershipNonce);
  if (
    !isDeepStrictEqual(prior, expected) ||
    path.join(binding.projectParent, input.enrollment.slug) !== binding.worktreeRoot ||
    binding.worktreeRoot !== record.cwd ||
    binding.worktreeRoot !== record.worktreeRoot
  ) {
    throw Error("Owner retention journal differs from the exact registered task");
  }
  await files.checkRoot();
  return pinJournalInput(input);
}

function assertRetentionIntent(
  prior: unknown,
): asserts prior is { baseCommit: string; ownershipNonce: string } {
  if (
    !prior ||
    typeof prior !== "object" ||
    !("baseCommit" in prior) ||
    typeof prior.baseCommit !== "string" ||
    !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(prior.baseCommit) ||
    !("ownershipNonce" in prior) ||
    typeof prior.ownershipNonce !== "string" ||
    !/^[a-f0-9-]{36}$/.test(prior.ownershipNonce)
  ) {
    throw Error("Owner retention intent fields are unavailable");
  }
}
