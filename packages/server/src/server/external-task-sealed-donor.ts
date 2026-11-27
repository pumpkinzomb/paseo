import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  sameExternalProjectStorage,
  type ExternalProjectStorage,
} from "./project-worktree-volume.js";
import type { ExternalEnrollmentJournalInput } from "./external-worktree-enrollment-journal.js";
import type { ExternalTaskGitRunner } from "./external-task-worktree.js";

interface WorkspaceDonorAuthority {
  /** Exact project, location and donor currently authorized by native host state. */
  projectId: string;
  hostId: string;
  sourceRoot: string;
  placement: ExternalProjectStorage;
  donor: { id: string; digest: string };
}

type VerifyRelease = (
  releases: string,
  id: string,
  digest: string,
) => Promise<{
  root: string;
  manifest: { sourceRevision: string; entries: Record<string, unknown> };
}>;
interface DonorPorts {
  hostId: string;
  authority(projectId: string): Promise<WorkspaceDonorAuthority | null>;
  git: ExternalTaskGitRunner;
  verify?: VerifyRelease;
}
async function nativeReleaseVerification(releases: string, id: string, digest: string) {
  // This path is the reviewed copy emitted along with native task dependency
  // preparation, never a module read from the selected task or donor.
  const relative = import.meta.url.endsWith(".ts")
    ? "../../../../scripts/dev-update-store.mjs"
    : "../../scripts/managed-dependencies/dev-update-store.mjs";
  const { verifyRelease } = (await import(new URL(relative, import.meta.url).href)) as {
    verifyRelease: VerifyRelease;
  };
  return verifyRelease(releases, id, digest);
}

async function realDirectory(file: string) {
  const stat = await lstat(file, { bigint: true });
  if (!stat.isDirectory() || (await realpath(file)) !== file)
    throw Error("External donor path is not a physical directory");
  return stat;
}

export async function attestExternalTaskSealedDonor(
  input: ExternalEnrollmentJournalInput,
  ports: DonorPorts,
) {
  const { enrollment, donor, projectId } = input;
  const authority = await ports.authority(projectId);
  if (
    !authority ||
    authority.projectId !== projectId ||
    !ports.hostId ||
    authority.hostId !== ports.hostId ||
    authority.sourceRoot !== enrollment.repository ||
    !sameExternalProjectStorage(authority.placement, enrollment.placement.profile) ||
    !isDeepStrictEqual(authority.donor, donor) ||
    !/^[A-Za-z0-9_-]{1,160}$/.test(donor.id) ||
    !/^[a-f0-9]{64}$/.test(donor.digest)
  )
    throw Error("The native registered project does not authorize this external donor");

  const releases = authority.placement.releases;
  const donorRoot = path.join(releases, donor.id);
  await enrollment.placement.assertCurrent(enrollment.projectParent);
  const [parent, release, actualDonor] = await Promise.all([
    realDirectory(enrollment.projectParent),
    realDirectory(releases),
    realDirectory(donorRoot),
  ]);
  if (parent.dev !== release.dev || parent.dev !== actualDonor.dev)
    throw Error("The sealed donor and task are not on the same volume");

  const verified = await (ports.verify ?? nativeReleaseVerification)(
    releases,
    donor.id,
    donor.digest,
  );
  if (
    verified.root !== donorRoot ||
    !/^[a-f0-9]{40}$/.test(verified.manifest.sourceRevision) ||
    !Object.keys(verified.manifest.entries).some((key) => /(^|\/)node_modules\//.test(key))
  )
    throw Error("The sealed release has no verified dependency tree");
  await ports.git(["cat-file", "-e", `${verified.manifest.sourceRevision}^{commit}`], {
    cwd: authority.sourceRoot,
    timeout: 15_000,
  });

  await enrollment.placement.assertCurrent(enrollment.projectParent);
  const verifiedStat = await realDirectory(donorRoot);
  if (
    verifiedStat.dev !== actualDonor.dev ||
    verifiedStat.ino !== actualDonor.ino ||
    !isDeepStrictEqual(await ports.authority(projectId), authority)
  )
    throw Error("The native external donor authority changed during verification");
}
