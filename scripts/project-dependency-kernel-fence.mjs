import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const stat = async (file) =>
  fs.lstat(file).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const flock = String.raw`
import errno, fcntl, sys
try:
 fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
except OSError as e:
 if e.errno not in (errno.EAGAIN, errno.EACCES): raise
 sys.exit(75)
`;
async function acquire(fd) {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/python3", ["-I", "-c", flock], {
      stdio: ["ignore", "ignore", "ignore", fd],
    });
    let error;
    child.once("error", (cause) => {
      error = cause;
    });
    child.once("close", (code) => {
      if (error) reject(error);
      else if (code === 0) resolve();
      else if (code === 75)
        reject(
          Object.assign(Error("Exact dependency writer is active"), { code: "KERNEL_WRITER_BUSY" }),
        );
      else reject(Error("Dependency kernel writer state is unconfirmed"));
    });
  });
}
async function directory(name, dev) {
  await fs.mkdir(name, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await fs.lstat(name);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid() ||
    info.mode & 0o077 ||
    info.dev !== dev ||
    (await fs.realpath(name)) !== name
  )
    throw Error("Unsafe dependency fence directory");
}
async function sync(name) {
  const fd = await fs.open(name, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}
async function publishOwner(record, named, bytes) {
  const temporary = path.join(record, `.writer-${randomUUID()}`);
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.link(temporary, named);
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return false;
  } finally {
    await fs.unlink(temporary);
    await sync(record);
  }
}

/** Never modifies an arbitrary root lock. Busy admission uses a hard link so
 * older runtimes still see the original exclusive path while a worker is in
 * flight. Only our exact named inode can be retired; the OFD inode is permanent. */
export async function enterProjectDependencyKernelFence({
  root,
  binding,
  authority,
  probe = false,
  beforeAdopting = async () => {},
}) {
  if (process.platform !== "darwin" || !/^[a-f0-9-]{36}$/.test(binding.preparationId))
    throw Error("Unsupported dependency kernel fence");
  const rootStat = await fs.lstat(root);
  if (
    !rootStat.isDirectory() ||
    rootStat.uid !== process.getuid() ||
    (await fs.realpath(root)) !== root
  )
    throw Error("Unsafe exact dependency fence root");
  const lab = path.join(root, ".lab");
  const record = path.join(lab, "dependency-writer-fences-v1");
  const named = path.join(record, binding.preparationId + ".json");
  const alias = path.join(root, ".managed-dependency-setup.lock");
  if ((await stat(alias)) && !same(await stat(alias), await stat(named)))
    throw Object.assign(Error("Legacy or unknown dependency setup fence"), { code: "EEXIST" });
  const ownerName = path.join(authority, binding.preparationId + ".json");
  const ownerBytes = (value) =>
    JSON.stringify({
      schemaVersion: 1,
      kind: "project-dependency-kernel-inode",
      binding,
      dev: value.dev,
      ino: value.ino,
    });
  async function enroll() {
    await directory(lab, rootStat.dev);
    await directory(record, rootStat.dev);
    const registry = await fs.lstat(path.dirname(authority));
    await directory(authority, registry.dev);
    if (
      !(await publishOwner(
        record,
        named,
        JSON.stringify({ schemaVersion: 1, kind: "project-dependency-kernel-writer", binding }),
      ))
    )
      throw Error("Another exact dependency fence is starting");
    const created = await fs.lstat(named);
    await sync(lab);
    await sync(root);
    if (!(await publishOwner(authority, ownerName, ownerBytes(created))))
      throw Error("Unexpected existing dependency inode authority");
    await sync(path.dirname(authority));
  }
  if (!probe && !(await stat(named))) await enroll();
  const before = await stat(named);
  if (!before) throw Error("No owned dependency writer fence");
  async function assertAttestation() {
    if ((await fs.realpath(ownerName)) !== ownerName)
      throw Error("Dependency writer authority is not physical");
    const f = await fs.open(
      ownerName,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const expected = Buffer.from(ownerBytes(before));
      const a = await f.stat();
      if (
        !a.isFile() ||
        a.nlink !== 1 ||
        a.uid !== process.getuid() ||
        (a.mode & 0o777) !== 0o600 ||
        a.size !== expected.length ||
        !(await f.readFile()).equals(expected)
      )
        throw Error("Exact dependency fence inode was not enrolled");
      if (!same(a, await stat(ownerName))) throw Error("Dependency enrollment changed");
    } finally {
      await f.close();
    }
  }
  const fd = await fs.open(named, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let entered = false;
  try {
    const expectedBytes = JSON.stringify({
      schemaVersion: 1,
      kind: "project-dependency-kernel-writer",
      binding,
    });
    const own = await fd.stat();
    async function validate() {
      await assertAttestation();
      const [m, link, direct, task] = await Promise.all([
        fd.stat(),
        stat(alias),
        stat(named),
        stat(root),
      ]);
      if (
        !m.isFile() ||
        m.uid !== process.getuid() ||
        (m.mode & 0o777) !== 0o600 ||
        m.size !== Buffer.byteLength(expectedBytes) ||
        m.mtimeMs !== own.mtimeMs ||
        !same(own, m) ||
        !same(before, m) ||
        !same(direct, m) ||
        !same(task, rootStat) ||
        (await fs.realpath(named)) !== named ||
        (await fs.realpath(root)) !== root ||
        m.nlink !== (link ? 2 : 1) ||
        (link && !same(link, m))
      )
        throw Error("Exact dependency kernel writer inode changed");
      const held = Buffer.alloc(Buffer.byteLength(expectedBytes));
      const { bytesRead } = await fd.read(held, 0, held.length, 0);
      if (bytesRead !== held.length || held.toString() !== expectedBytes)
        throw Error("Exact dependency kernel writer binding changed");
      return link;
    }
    await validate();
    await acquire(fd.fd);
    const prior = await validate();
    if (prior || probe) await beforeAdopting();
    if (probe) {
      // Probes do not release the old compatibility pathname. A subsequent
      // actual writer must independently hold the same kernel guard.
      return null;
    }
    if (!prior) await fs.link(named, alias);
    if (!(await validate())) throw Error("Dependency compatibility fence disappeared");
    await sync(root);
    entered = true;
    return {
      fd: fd.fd,
      async assert() {
        if (!(await validate())) throw Error("Dependency compatibility fence disappeared");
      },
      async close() {
        try {
          if (!(await validate())) throw Error("Dependency compatibility fence disappeared");
          await fs.unlink(alias);
          await sync(root);
        } finally {
          await fd.close();
        }
      },
    };
  } finally {
    if (!entered) await fd.close();
  }
}
