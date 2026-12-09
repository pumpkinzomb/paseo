import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { resolvePaseoWorktreesBaseRoot } from "../utils/worktree.js";

interface VolumeStat {
  dev: number;
  ino: number;
  isDirectory(): boolean;
}

export interface TaskWorktreeVolumePorts {
  mountsRoot: string;
  stat(file: string): Promise<VolumeStat>;
  canonical(file: string): Promise<string>;
  mkdir(file: string): Promise<unknown>;
}

const native: TaskWorktreeVolumePorts = {
  mountsRoot: "/Volumes",
  stat: lstat,
  canonical: realpath,
  mkdir: (file) => mkdir(file),
};

export interface TaskWorktreeVolume {
  assertDirectory(file: string): Promise<void>;
  prepareParent(file: string): Promise<void>;
}

function containingMount(file: string, mountsRoot: string): string | null {
  const relative = path.relative(mountsRoot, file);
  if (relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative))
    return null;
  const name = relative.split(path.sep)[0];
  return name ? path.join(mountsRoot, name) : null;
}

export async function resolveTaskWorktreeVolume(
  input: {
    cwd: string;
    repoRoot: string;
    paseoHome?: string;
    worktreesRoot?: string;
    preferredRoot?: string;
    storageChoice?: "automatic" | "internal";
  },
  ports: TaskWorktreeVolumePorts = native,
): Promise<{ root: string; volume: TaskWorktreeVolume } | null> {
  const configured = resolvePaseoWorktreesBaseRoot(input);
  let root = input.preferredRoot ?? configured;
  if (root === ports.mountsRoot)
    throw Error("Choose a worktree directory on the SSD, not the volume mount directory.");
  let mount = containingMount(root, ports.mountsRoot);
  if (
    input.storageChoice !== "internal" &&
    !input.preferredRoot &&
    !input.worktreesRoot &&
    !mount
  ) {
    for (const source of [input.cwd, input.repoRoot]) {
      const normalized = path.resolve(source);
      mount = containingMount(normalized, ports.mountsRoot);
      if (!mount) {
        try {
          mount = containingMount(await ports.canonical(normalized), ports.mountsRoot);
        } catch {
          // Ordinary project path resolution still reports its own errors.
        }
      }
      if (mount) {
        root = path.join(mount, ".paseo-worktrees");
        break;
      }
    }
  }
  if (!mount) return null;
  const selected = mount;
  const unavailable = () =>
    new Error(
      `Worktree SSD is unavailable at ${selected}. Reconnect it or change the project's storage location. No internal worktree was created.`,
    );
  async function verifyMount(expected?: VolumeStat) {
    try {
      const [parent, current, canonical] = await Promise.all([
        ports.stat(ports.mountsRoot),
        ports.stat(selected),
        ports.canonical(selected),
      ]);
      if (
        !current.isDirectory() ||
        current.dev === parent.dev ||
        canonical !== selected ||
        (expected && (current.dev !== expected.dev || current.ino !== expected.ino))
      )
        throw unavailable();
      return current;
    } catch {
      throw unavailable();
    }
  }
  const identity = await verifyMount();
  function components(file: string) {
    if (path.resolve(file) !== file || containingMount(file, ports.mountsRoot) !== selected)
      throw unavailable();
    return path.relative(selected, file).split(path.sep).filter(Boolean);
  }
  async function requireMountedDirectory(file: string) {
    const [observed, canonical] = await Promise.all([ports.stat(file), ports.canonical(file)]);
    if (!observed.isDirectory() || observed.dev !== identity.dev || canonical !== file)
      throw unavailable();
  }
  const volume: TaskWorktreeVolume = {
    async assertDirectory(file) {
      components(file);
      try {
        await verifyMount(identity);
        await requireMountedDirectory(file);
      } catch (cause) {
        throw new Error(unavailable().message, { cause });
      }
    },
    async prepareParent(file) {
      const parts = components(file);
      try {
        let parent = selected;
        for (const part of parts) {
          await verifyMount(identity);
          await requireMountedDirectory(parent);
          parent = path.join(parent, part);
          try {
            // Deliberately never recursive: an unmounted /Volumes entry must
            // not be recreated (or its children written onto the system disk).
            await ports.mkdir(parent);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
          await requireMountedDirectory(parent);
        }
        await verifyMount(identity);
      } catch (cause) {
        throw new Error(unavailable().message, { cause });
      }
    },
  };
  return { root, volume };
}
