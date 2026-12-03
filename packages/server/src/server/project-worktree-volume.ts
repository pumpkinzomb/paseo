import { execFile, spawn } from "node:child_process";
import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const mountsRoot = "/Volumes";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
interface Stat {
  dev: bigint | number;
  ino: bigint | number;
  isDirectory(): boolean;
}
interface DiskInfo {
  MountPoint?: unknown;
  VolumeUUID?: unknown;
  FilesystemType?: unknown;
  Internal?: unknown;
}
interface Ports {
  stat(file: string): Promise<Stat>;
  canonical(file: string): Promise<string>;
  disk(mount: string): Promise<DiskInfo>;
}

export interface ExternalProjectStorage {
  mount: string;
  volumeUuid: string;
  worktreesRoot: string;
  releases: string;
}

/** Darwin uses uppercase display UUIDs; persist one canonical representation. */
export function canonicalExternalProjectStorage(
  profile: ExternalProjectStorage,
): ExternalProjectStorage {
  if (!uuid.test(profile.volumeUuid)) throw Error("Invalid external volume UUID");
  return { ...profile, volumeUuid: profile.volumeUuid.toLowerCase() };
}

export function sameExternalProjectStorage(
  left: ExternalProjectStorage | undefined,
  right: ExternalProjectStorage | undefined,
): boolean {
  return Boolean(
    left &&
    right &&
    uuid.test(left.volumeUuid) &&
    uuid.test(right.volumeUuid) &&
    left.mount === right.mount &&
    left.worktreesRoot === right.worktreesRoot &&
    left.releases === right.releases &&
    left.volumeUuid.toLowerCase() === right.volumeUuid.toLowerCase(),
  );
}

export interface ExternalProjectPlacement {
  kind: "external";
  readonly profile: Readonly<ExternalProjectStorage>;
  assertCurrent(projectParent?: string, taskRoot?: string): Promise<void>;
}
export type ProjectPlacement = { kind: "internal" } | ExternalProjectPlacement;

function child(parent: string, file: string): boolean {
  const relative = path.relative(parent, file);
  return Boolean(
    path.isAbsolute(file) &&
    relative &&
    relative !== ".." &&
    !relative.startsWith("../") &&
    !path.isAbsolute(relative) &&
    path.normalize(file) === file,
  );
}

async function parseDiskInfo(xml: string): Promise<DiskInfo> {
  return new Promise((resolve, reject) => {
    const process = spawn("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 5000,
    });
    let output = "";
    process.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      if (output.length > 256 * 1024) process.kill();
    });
    process.on("error", reject);
    process.stdin.on("error", reject);
    process.on("close", (code) => {
      if (code !== 0) return reject(Error("Cannot decode the external volume identity"));
      try {
        resolve(JSON.parse(output));
      } catch (error) {
        reject(error);
      }
    });
    process.stdin.end(xml);
  });
}

async function readMacDisk(mount: string): Promise<DiskInfo> {
  if (process.platform !== "darwin") throw Error("External APFS storage only supported on macOS");
  const result = await exec("/usr/sbin/diskutil", ["info", "-plist", mount], {
    maxBuffer: 256 * 1024,
    timeout: 5000,
  });
  return parseDiskInfo(result.stdout);
}

const defaultPorts: Ports = {
  stat: (file) => lstat(file, { bigint: true }),
  canonical: realpath,
  disk: readMacDisk,
};

function validateProfile(profile: ExternalProjectStorage): void {
  if (
    !child(mountsRoot, profile.mount) ||
    path.dirname(profile.mount) !== mountsRoot ||
    !uuid.test(profile.volumeUuid) ||
    !child(profile.mount, profile.worktreesRoot) ||
    !child(profile.mount, profile.releases) ||
    profile.worktreesRoot === profile.releases ||
    child(profile.worktreesRoot, profile.releases) ||
    child(profile.releases, profile.worktreesRoot)
  )
    throw Error("Invalid external project storage profile");
}

async function statIfPresent(file: string, ports: Ports): Promise<Stat | null> {
  try {
    return await ports.stat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function placementDirectories(
  profile: ExternalProjectStorage,
  projectParent?: string,
  taskRoot?: string,
) {
  const directories = [profile.worktreesRoot, profile.releases];
  if (projectParent) {
    if (
      path.dirname(projectParent) !== profile.worktreesRoot ||
      !child(profile.worktreesRoot, projectParent)
    )
      throw Error("External worktree project parent is outside its selected root");
    directories.push(projectParent);
  }
  if (taskRoot) {
    if (
      !projectParent ||
      path.dirname(taskRoot) !== projectParent ||
      !child(projectParent, taskRoot)
    )
      throw Error("External task is outside its exact registered project directory");
    directories.push(taskRoot);
  }
  return directories;
}

/** When a profile is present, absence alone selects internal storage. Wrong
 * disks, links, inaccessible/incomplete mounts and malformed profiles fail
 * closed. Existing workspaces must not be routed using this new-task policy. */
export async function selectNewProjectPlacement(
  profile: ExternalProjectStorage | undefined,
  ports: Ports = defaultPorts,
): Promise<ProjectPlacement> {
  if (!profile) return { kind: "internal" };
  // Bind the returned fence to a snapshot, not a mutable configuration object.
  const pinned = canonicalExternalProjectStorage(profile);
  validateProfile(pinned);
  const initial = await statIfPresent(pinned.mount, ports);
  if (!initial) return { kind: "internal" };
  const parent = await ports.stat(mountsRoot);
  const assertCurrent = async (projectParent?: string, taskRoot?: string) => {
    const [{ MountPoint, VolumeUUID, FilesystemType, Internal }, current] = await Promise.all([
      ports.disk(pinned.mount),
      ports.stat(pinned.mount),
    ]);
    if (
      !current.isDirectory() ||
      current.dev === parent.dev ||
      current.dev !== initial.dev ||
      current.ino !== initial.ino ||
      (await ports.canonical(pinned.mount)) !== pinned.mount ||
      MountPoint !== pinned.mount ||
      typeof VolumeUUID !== "string" ||
      VolumeUUID.toLowerCase() !== pinned.volumeUuid.toLowerCase() ||
      FilesystemType !== "apfs" ||
      Internal !== false
    )
      throw Error("External APFS project volume identity changed or is not available");

    const directories = placementDirectories(pinned, projectParent, taskRoot);
    for (const directory of directories) {
      const observed = await ports.stat(directory);
      if (
        !observed.isDirectory() ||
        observed.dev !== current.dev ||
        (await ports.canonical(directory)) !== directory
      )
        throw Error(
          "External worktree or verified donor directory is not on the selected APFS volume",
        );
    }
    const confirmed = await ports.stat(pinned.mount);
    if (confirmed.dev !== current.dev || confirmed.ino !== current.ino)
      throw Error("External APFS project volume changed during validation");
  };
  await assertCurrent();
  return { kind: "external", profile: Object.freeze({ ...pinned }), assertCurrent };
}

export interface PinnedExternalTaskPlacement {
  storage: ExternalProjectStorage;
  projectParent: string;
  worktreeRoot: string;
}

/** An issued external task belongs to its recorded mount and absolute root. A
 * missing or replaced mount does not make it an internal task. Call with
 * host-owned registry data only, never request-provided paths. */
export async function requirePinnedExternalTaskPlacement(
  binding: PinnedExternalTaskPlacement,
  ports: Ports = defaultPorts,
): Promise<ExternalProjectPlacement> {
  const { projectParent, worktreeRoot } = binding;
  const selected = await selectNewProjectPlacement(binding.storage, ports);
  if (selected.kind !== "external")
    throw Error("Reconnect the registered external APFS volume for this task");
  await selected.assertCurrent(projectParent, worktreeRoot);
  return selected;
}

/** Only the installed host owner's explicit save may create these fixed directories.
 * Never recurse, follow aliases, create a mount point, or move existing content. */
export async function prepareDefaultProjectStorage(
  mount: string,
  assertAuthorized: () => void,
  ports: Ports & { create(file: string): Promise<void> } = {
    ...defaultPorts,
    create: async (file) => {
      await mkdir(file, { mode: 0o700 });
    },
  },
): Promise<ExternalProjectStorage> {
  if (!child(mountsRoot, mount) || path.dirname(mount) !== mountsRoot)
    throw Error("Choose the root of a mounted external APFS volume");
  assertAuthorized();
  const initial = await ports.stat(mount);
  const mounts = await ports.stat(mountsRoot);
  const disk = await ports.disk(mount);
  if (typeof disk.VolumeUUID !== "string")
    throw Error("Cannot verify the external volume identity");
  const volumeUuid = disk.VolumeUUID.toLowerCase();
  const base = path.join(mount, "Paseo");
  const worktreesRoot = path.join(base, "worktrees");
  const releases = path.join(base, "dependency-releases");
  const profile = { mount, volumeUuid, worktreesRoot, releases };
  validateProfile(profile);
  const assertMount = async () => {
    const [observed, current] = await Promise.all([ports.stat(mount), ports.disk(mount)]);
    if (
      !observed.isDirectory() ||
      observed.dev === mounts.dev ||
      observed.dev !== initial.dev ||
      observed.ino !== initial.ino ||
      (await ports.canonical(mount)) !== mount ||
      current.MountPoint !== mount ||
      typeof current.VolumeUUID !== "string" ||
      current.VolumeUUID.toLowerCase() !== volumeUuid ||
      current.FilesystemType !== "apfs" ||
      current.Internal !== false
    )
      throw Error("External APFS project volume identity changed or is not available");
  };
  const verifyDirectory = async (file: string, entry: Stat) => {
    if (!entry.isDirectory() || entry.dev !== initial.dev || (await ports.canonical(file)) !== file)
      throw Error("A default Paseo directory is not a physical folder on the selected volume");
  };
  // Refuse an invalid existing path before creating any of its siblings.
  await assertMount();
  for (const file of [base, worktreesRoot, releases]) {
    const entry = await statIfPresent(file, ports);
    if (entry) await verifyDirectory(file, entry);
  }
  for (const file of [base, worktreesRoot, releases]) {
    await assertMount();
    if (file !== base) await verifyDirectory(base, await ports.stat(base));
    const entry = await statIfPresent(file, ports);
    if (!entry) {
      assertAuthorized();
      try {
        await ports.create(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    await verifyDirectory(file, await ports.stat(file));
  }
  await assertMount();
  assertAuthorized();
  return profile;
}

/** Convert owner-selected, already-existing folders to a profile. The client
 * does not tell us the UUID, filesystem, or device number. This is a safe
 * preflight for a future owner-only registration action, not persistence. */
export async function inspectSelectedProjectStorage(
  selection: Pick<ExternalProjectStorage, "worktreesRoot" | "releases">,
  ports: Ports = defaultPorts,
): Promise<Readonly<ExternalProjectStorage>> {
  const relative = path.relative(mountsRoot, selection.worktreesRoot);
  if (!child(mountsRoot, selection.worktreesRoot) || !relative.includes(path.sep))
    throw Error("Choose worktree storage inside a mounted external volume");
  const mount = path.join(mountsRoot, relative.split(path.sep)[0]!);
  const disk = await ports.disk(mount);
  if (typeof disk.VolumeUUID !== "string")
    throw Error("Cannot verify the selected external volume identity");
  const selected = await selectNewProjectPlacement(
    { ...selection, mount, volumeUuid: disk.VolumeUUID },
    ports,
  );
  if (selected.kind !== "external") throw Error("The selected external volume was disconnected");
  return selected.profile;
}

/** Create only the exact project's parent, which external Git dispatch
 * requires to already exist. Existing directories are verified and reused. */
export async function ensureExternalProjectParent(
  profile: ExternalProjectStorage,
  projectId: string,
  assertAuthorized: () => void,
  ports: Ports & { create(file: string): Promise<void> } = {
    ...defaultPorts,
    create: async (file) => {
      await mkdir(file, { mode: 0o700 });
    },
  },
): Promise<void> {
  if (!/^prj_[A-Za-z0-9_-]{1,128}$/.test(projectId))
    throw Error("Invalid registered project identity");
  assertAuthorized();
  const placement = await selectNewProjectPlacement(profile, ports);
  if (placement.kind !== "external") throw Error("Reconnect the exact volume before registering");
  const parent = path.join(profile.worktreesRoot, projectId);
  if (!(await statIfPresent(parent, ports))) {
    await placement.assertCurrent();
    assertAuthorized();
    try {
      await ports.create(parent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  await placement.assertCurrent(parent);
  assertAuthorized();
}

interface BoundWorkspace {
  workspacePurpose?: string;
  isPaseoOwnedWorktree: boolean;
  cwd: string;
  worktreeRoot: string | null;
  externalTaskPlacement?: PinnedExternalTaskPlacement;
}

/** Only trusted registry records may reach this guard. Existing internal
 * workspaces have no binding and retain their current behavior. */
export async function assertWorkspaceTaskStorage(
  record: BoundWorkspace | null | undefined,
  ports: Ports = defaultPorts,
): Promise<void> {
  if (!record?.externalTaskPlacement) return;
  const placement = record.externalTaskPlacement;
  if (
    !record.isPaseoOwnedWorktree ||
    record.workspacePurpose !== "task" ||
    record.worktreeRoot !== placement.worktreeRoot ||
    (record.cwd !== placement.worktreeRoot && !child(placement.worktreeRoot, record.cwd))
  )
    throw Error("Registered task no longer matches its external volume binding");
  await requirePinnedExternalTaskPlacement(placement, ports);
}
