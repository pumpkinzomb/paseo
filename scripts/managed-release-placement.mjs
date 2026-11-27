import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { isDeepStrictEqual as equal } from "node:util";
import {
  requirePinnedExternalTaskPlacement,
  selectNewProjectPlacement,
  sameExternalProjectStorage,
} from "../packages/server/src/server/project-worktree-volume.ts";

const projectIdPattern = /^prj_[A-Za-z0-9_-]{1,128}$/;

function within(parent, file) {
  const relative = path.relative(parent, file);
  return (
    path.normalize(file) === file &&
    path.isAbsolute(file) &&
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative)
  );
}

async function physicalDirectory(directory) {
  const info = await lstat(directory, { bigint: true });
  if (
    !info.isDirectory() ||
    info.uid !== BigInt(process.getuid()) ||
    (info.mode & 0o022n) !== 0n ||
    (await realpath(directory)) !== directory
  )
    throw Error("Release scratch directory must be an owned physical directory");
  return { dev: String(info.dev), ino: String(info.ino) };
}

function assertNativeProject(project, source) {
  if (
    !project ||
    project.projectId !== source.projectId ||
    project.kind !== "git" ||
    project.archivedAt ||
    project.rootPath !== source.repository
  )
    throw Error("Release source is not the active native Git project");
}

function assertExistingTask(task, source, workspaceId) {
  if (
    !task ||
    task.workspaceId !== workspaceId ||
    task.projectId !== source.projectId ||
    task.mainRepoRoot !== source.repository ||
    task.kind !== "worktree" ||
    !task.isPaseoOwnedWorktree ||
    task.archivedAt ||
    typeof task.worktreeRoot !== "string" ||
    typeof task.cwd !== "string" ||
    !path.isAbsolute(task.worktreeRoot) ||
    (task.cwd !== task.worktreeRoot && !within(task.worktreeRoot, task.cwd))
  )
    throw Error("Release task is not the exact registered workspace");
  if (
    task.externalTaskPlacement &&
    (task.workspacePurpose !== "task" ||
      task.worktreeRoot !== task.externalTaskPlacement.worktreeRoot)
  )
    throw Error("Registered release task does not match its external placement");
  if (!task.externalTaskPlacement && within("/Volumes", task.worktreeRoot))
    throw Error("An external release task must have a pinned native storage binding");
}

function activePreference(project) {
  const profile = project.projectStorageLocations;
  if (profile?.preferredLocationId == null) return undefined;
  if (!Array.isArray(profile.locations) || !Number.isSafeInteger(profile.revision))
    throw Error("Release project storage preference is malformed");
  const chosen = profile.locations.filter((entry) => entry.id === profile.preferredLocationId);
  if (chosen.length !== 1) throw Error("Release storage preference is not uniquely registered");
  return chosen[0].placement;
}

/**
 * A selection for a NEW disposable producer checkout, never a workspace move
 * or an instruction to delete a directory. Calls are made with daemon-owned
 * project/workspace readers and a source already authenticated by native
 * project discovery, never a client JSON path or a mount display name.
 *
 * For an existing task, pass its stable workspace ID. It keeps its enrolled
 * volume; disconnect is not permission to make an internal substitute.
 * Neither this function nor its returned plan changes the source worktree
 * or the fixed installed updater database and archive roots.
 */
export async function planManagedReleasePlacement(
  { source: input, workspaceId, internalRoot },
  ports,
) {
  const source = Object.freeze({ ...input });
  if (
    !projectIdPattern.test(source.projectId ?? "") ||
    !path.isAbsolute(source.repository ?? "") ||
    !source.repositoryIdentity ||
    !ports.authorized()
  )
    throw Error("Exact native release source and authority are required");

  const verifySource = async () => {
    if (
      !ports.authorized() ||
      (await ports.repositoryIdentity(source.repository)) !== source.repositoryIdentity
    )
      throw Error("Release project repository identity or authority changed");
  };
  await verifySource();
  const project = structuredClone(await ports.project(source.projectId));
  assertNativeProject(project, source);

  const task = workspaceId ? structuredClone(await ports.workspace(workspaceId)) : null;
  if (workspaceId) assertExistingTask(task, source, workspaceId);
  const pinned = task?.externalTaskPlacement;
  const select = ports.select ?? selectNewProjectPlacement;
  const verifyPinned = ports.requirePinned ?? requirePinnedExternalTaskPlacement;
  const preferred = task ? undefined : activePreference(project);
  const selected = pinned ? await verifyPinned(pinned) : await select(preferred);
  const external = selected.kind === "external";
  if (pinned && !external) throw Error("Reconnect the registered external release task volume");
  if (external && !sameExternalProjectStorage(selected.profile, pinned?.storage ?? preferred))
    throw Error("External release storage was not selected by the native project");
  const scratchParent = external ? selected.profile.releases : internalRoot;
  const protectedRoots = [
    source.repository,
    ...(task ? [task.worktreeRoot] : []),
    path.join(os.userInfo().homedir, ".paseo-installed"),
    path.join(os.userInfo().homedir, "Documents", "Paseo"),
  ];
  const reserved = (directory) =>
    protectedRoots.some(
      (root) => directory === root || within(root, directory) || within(directory, root),
    );
  if (!path.isAbsolute(scratchParent ?? "") || reserved(scratchParent))
    throw Error("Release scratch must not be placed inside an existing source checkout");

  const identity = ports.directoryIdentity ?? physicalDirectory;
  const scratchIdentity = await identity(scratchParent);
  const taskIdentity = task ? await identity(task.worktreeRoot) : null;
  let producer;
  const assertCurrent = async () => {
    await verifySource();
    const observed = await ports.project(source.projectId);
    assertNativeProject(observed, source);
    if (workspaceId) {
      const latest = await ports.workspace(workspaceId);
      assertExistingTask(latest, source, workspaceId);
      if (
        !equal(pinned, latest.externalTaskPlacement) ||
        latest.worktreeRoot !== task.worktreeRoot ||
        latest.cwd !== task.cwd ||
        !equal(await identity(task.worktreeRoot), taskIdentity)
      )
        throw Error("The existing release workspace changed; create a fresh plan");
    } else if (!equal(observed.projectStorageLocations, project.projectStorageLocations)) {
      throw Error("The saved release storage preference changed; create a fresh plan");
    }
    if (external) await selected.assertCurrent(pinned?.projectParent, pinned?.worktreeRoot);
    else if (preferred && (await select(preferred)).kind !== "internal")
      throw Error("The preferred release volume returned; create a fresh plan");
    if (!ports.authorized() || !equal(await identity(scratchParent), scratchIdentity))
      throw Error("Release scratch parent identity or authority changed");
  };
  await assertCurrent();

  return Object.freeze({
    source,
    kind: external ? "external" : "internal",
    reason: task
      ? "existing-workspace"
      : external
        ? "preferred-location"
        : preferred
          ? "preferred-volume-absent"
          : "unconfigured",
    scratchParent,
    assertCurrent,
    async assertProducer(root) {
      await assertCurrent();
      if (typeof root !== "string" || !within(scratchParent, root) || reserved(root))
        throw Error("The isolated release producer escaped its selected scratch volume");
      const observed = await identity(root);
      if (observed.dev !== scratchIdentity.dev)
        throw Error("The isolated release producer escaped its selected scratch volume");
      if (producer && (producer.root !== root || !equal(producer.identity, observed)))
        throw Error("The exact isolated release producer changed");
      producer ??= { root, identity: observed };
      // Existing signing proof binds the newly prepared exact committed clone.
      // This promise proves only physical placement and cannot publish or Apply.
    },
  });
}
