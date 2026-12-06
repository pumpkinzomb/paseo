import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  createOwnedTaskDependencyScratch,
  reclaimOwnedTaskDependencyScratch,
} from "./owned-task-dependency-scratch.mjs";

const exec = promisify(execFile);
const uid = () => process.getuid?.();
const stat = async (name) =>
  fs.lstat(name).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
const same = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino;
async function physicalDirectory(name, device, privateMode = false) {
  const info = await fs.lstat(name);
  if (
    !info.isDirectory() ||
    info.uid !== uid() ||
    info.mode & (privateMode ? 0o077 : 0o022) ||
    (device !== undefined && info.dev !== device) ||
    (await fs.realpath(name)) !== name
  )
    throw Error("Dependency staging path is not the exact private directory");
  return info;
}
async function sync(name) {
  const fd = await fs.open(name, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

export async function isProjectDependencyStageInUse(
  directory,
  { execCommand = exec, platform = process.platform } = {},
) {
  if (platform !== "darwin") return true;
  const options = {
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" },
  };
  const failure = (probe, cause) => {
    let probeFailure = "process_error";
    if (cause.killed) probeFailure = "timeout";
    else if (["EACCES", "EPERM"].includes(cause.code)) probeFailure = "permission";
    return Object.assign(Error("Dependency scratch consumer check failed", { cause }), {
      code: "DEPENDENCY_SCRATCH_PROBE_FAILED",
      probe,
      probeFailure,
    });
  };
  let processes;
  try {
    processes = await execCommand("/bin/ps", ["-axo", "command="], options);
  } catch (error) {
    throw failure("ps", error);
  }
  if (processes.stderr || processes.stdout.includes(directory)) return true;
  try {
    const open = await execCommand("/usr/sbin/lsof", ["-nP", "-a", "-u", String(uid()), "-F0pn"], {
      ...options,
      maxBuffer: 32 * 1024 * 1024,
    });
    // Enumerate this user's open files, not the entire dependency tree (+D).
    // NUL fields preserve path boundaries without a recursive filesystem walk.
    return (
      !!open.stderr ||
      open.stdout.split("\0").some((field) => {
        const value = field.replace(/^\n/, "");
        return (
          value.startsWith("n") &&
          (value.slice(1) === directory || value.slice(1).startsWith(directory + path.sep))
        );
      })
    );
  } catch (error) {
    if (error.code === 1 && !error.stdout && !error.stderr) return false;
    throw failure("lsof", error);
  }
}

function dependencyRoots(entries) {
  return [
    ...new Set(
      Object.keys(entries).map((file) => {
        const parts = file.split("/");
        const boundary = parts.indexOf("node_modules");
        if (
          boundary === -1 ||
          boundary === parts.length - 1 ||
          parts.some(
            (segment) => !segment || segment === "." || segment === ".." || segment.includes("\\"),
          )
        )
          throw Error("Unexpected private dependency route");
        return parts.slice(0, boundary + 1).join("/");
      }),
    ),
  ].sort();
}

const macRenameExcl = String.raw`
import ctypes, errno, json, os, sys
if os.environ.get("PASEO_NATIVE_DEPENDENCY_FENCE") == "1": os.fstat(3)
a,b=json.loads(sys.argv[1])
fn=ctypes.CDLL(None,use_errno=True).renamex_np
fn.argtypes=[ctypes.c_char_p,ctypes.c_char_p,ctypes.c_uint]
fn.restype=ctypes.c_int
if fn(os.fsencode(a),os.fsencode(b),4)!=0:
 code=ctypes.get_errno()
 if code in (errno.EPERM,errno.EACCES):
  sys.stderr.write('PASEO_NATIVE_DEPENDENCY_PERMISSION\n')
  sys.exit(77)
 raise OSError(code,os.strerror(code))
`;
async function exclusiveMove(from, to, fd) {
  if (process.platform !== "darwin") throw Error("Exclusive dependency publication unavailable");
  return new Promise((resolve, reject) => {
    const child = spawn(
      "/usr/bin/python3",
      ["-I", "-c", macRenameExcl, JSON.stringify([from, to])],
      {
        stdio: ["ignore", "ignore", "pipe", ...(fd === undefined ? [] : [fd])],
        env: {
          PATH: "/usr/bin:/bin",
          LC_ALL: "C",
          ...(fd === undefined ? {} : { PASEO_NATIVE_DEPENDENCY_FENCE: "1" }),
        },
      },
    );
    let stderr = "",
      launched;
    child.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-4096);
    });
    child.once("error", (cause) => {
      launched = cause;
    });
    child.once("close", (code) => {
      if (launched) reject(launched);
      else if (code === 0) resolve();
      else if (code === 77 && stderr.trim() === "PASEO_NATIVE_DEPENDENCY_PERMISSION")
        reject(Object.assign(Error("Native dependency publication denied"), { code: "EACCES" }));
      else reject(Error("Exclusive dependency publication failed"));
    });
  });
}

/** Admission already requires the registered generation and exclusive setup
 * lock. Only an exact previous writer closure in the durable issued context
 * may reclaim its private clone scratch. Never inspect or adopt legacy roots. */
export async function openProjectDependencyStage({
  root,
  registry,
  binding,
  previousWriterClosed,
  donor,
  entries,
  active = isProjectDependencyStageInUse,
  assertReclaimExclusive,
}) {
  if (!/^[a-f0-9-]{36}$/.test(binding.id)) throw Error("Exact task preparation ID required");
  await fs.mkdir(registry, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const rootInfo = await physicalDirectory(root);
  const registryInfo = await physicalDirectory(registry, undefined, true);
  const token = binding.id;
  const intent = path.join(registry, `${token}.publishing.json`);
  const owner = path.join(registry, `${token}.json`);
  if (await stat(intent))
    throw Error("Owned dependency publication requires its exact recovery transaction");
  if (await stat(owner)) {
    await reclaimOwnedTaskDependencyScratch({
      taskRoot: root,
      registry,
      token,
      binding,
      assertWriterClosed: async () => previousWriterClosed === true,
      verifyDonor: async () => ({ ...donor, entries }),
      active,
      retireOwner: true,
      assertReclaimExclusive,
    });
  }
  const { scratch } = await createOwnedTaskDependencyScratch({
    taskRoot: root,
    registry,
    binding,
    token,
  });
  const scratchInfo = await physicalDirectory(scratch, rootInfo.dev, true);
  return {
    scratch,
    async publish({ signal, revalidate, onWriter, writerFenceFd, beforePublish = async () => {} }) {
      const verifyScope = async () => {
        if (
          !same(await physicalDirectory(root), rootInfo) ||
          !same(await physicalDirectory(registry, undefined, true), registryInfo) ||
          !same(await physicalDirectory(scratch, rootInfo.dev, true), scratchInfo)
        )
          throw Error("Dependency publication roots changed");
        await revalidate();
      };
      const roots = dependencyRoots(entries);
      const mapped = [];
      await verifyScope();
      for (const relative of roots) {
        const from = path.join(scratch, relative);
        const to = path.join(root, relative);
        const identity = await physicalDirectory(from, rootInfo.dev);
        await physicalDirectory(path.dirname(to), rootInfo.dev);
        if (await stat(to)) throw Error("Dependency publication cannot overwrite a task root");
        mapped.push({ from, to, dev: identity.dev, ino: identity.ino });
      }
      signal?.throwIfAborted();
      const file = await fs.open(intent, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify({ schemaVersion: 1, token, binding, roots: mapped }));
        await file.sync();
      } finally {
        await file.close();
      }
      await sync(registry);
      await beforePublish();
      // Interruptions after this durable intent are not clone-retry authority.
      for (const entry of mapped) {
        signal?.throwIfAborted();
        await verifyScope();
        if (
          !same(await physicalDirectory(entry.from, rootInfo.dev), entry) ||
          (await stat(entry.to))
        )
          throw Error("Dependency publication target changed");
        await onWriter?.("starting");
        try {
          await exclusiveMove(entry.from, entry.to, writerFenceFd);
        } finally {
          await onWriter?.("closed");
        }
        if (!same(await physicalDirectory(entry.to, rootInfo.dev), entry))
          throw Error("Published dependency root identity changed");
        await sync(path.dirname(entry.to));
        await sync(path.dirname(entry.from));
      }
    },
  };
}

async function readPublishIntent(intent) {
  const descriptor = await fs.open(
    intent,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const before = await descriptor.stat();
    if (
      !before.isFile() ||
      before.uid !== uid() ||
      before.nlink !== 1 ||
      (before.mode & 0o777) !== 0o600 ||
      before.size > 128 * 1024 ||
      (await fs.realpath(intent)) !== intent
    )
      throw Error("Unsafe private dependency publish intent");
    const data = Buffer.alloc(before.size + 1);
    const { bytesRead } = await descriptor.read(data, 0, data.length, 0);
    const current = await descriptor.stat();
    if (
      bytesRead !== before.size ||
      !same(before, current) ||
      current.ctimeMs !== before.ctimeMs ||
      !same(current, await stat(intent))
    )
      throw Error("Dependency publish intent changed");
    return JSON.parse(data.subarray(0, bytesRead).toString());
  } finally {
    await descriptor.close();
  }
}

/** Lightweight probe only. Full receipt readiness still requires the original
 * trusted worker to verify the sealed donor and complete tree under its lock. */
export async function hasFullyPromotedDependencyStage({
  root,
  registry,
  binding,
  entries,
  syncParents = false,
}) {
  const intent = path.join(registry, `${binding.id}.publishing.json`);
  const plan = await readPublishIntent(intent);
  const device = (await physicalDirectory(root)).dev;
  const scratch = path.join(root, ".lab", `dependency-scratch-${binding.id}`);
  await physicalDirectory(scratch, device, true);
  const roots = dependencyRoots(entries);
  if (
    plan?.schemaVersion !== 1 ||
    plan.token !== binding.id ||
    JSON.stringify(plan.binding) !== JSON.stringify(binding) ||
    !Array.isArray(plan.roots) ||
    plan.roots.length !== roots.length
  )
    throw Error("Exact dependency publish intent changed");
  for (const [index, relative] of roots.entries()) {
    const expected = plan.roots[index];
    const from = path.join(scratch, relative);
    const to = path.join(root, relative);
    if (
      expected?.from !== from ||
      expected?.to !== to ||
      (await stat(from)) ||
      !same(await physicalDirectory(to, device), expected)
    )
      throw Error("Interrupted dependency publication requires preservation");
  }
  if (syncParents) {
    for (const relative of roots) await sync(path.dirname(path.join(root, relative)));
  }
}
