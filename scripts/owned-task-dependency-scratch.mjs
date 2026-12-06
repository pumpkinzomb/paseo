// A narrow builder primitive, not a discovery or adoption API. The daemon
// must independently prove its exact preparation worker is closed and idle.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { verifyDependencyEntries } from "./dev-update-dependencies.mjs";

const absent = async (file) => {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
};
const identity = ({ dev, ino }) => ({ dev, ino });
const same = (actual, expected) =>
  actual && actual.dev === expected.dev && actual.ino === expected.ino;
const inside = (root, child) => {
  const relative = path.relative(root, child);
  return (
    relative !== "" &&
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`)
  );
};

async function directory(dir, privateMode = false) {
  const info = await fs.lstat(dir);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode & (privateMode ? 0o077 : 0o022) ||
    (await fs.realpath(dir)) !== dir
  ) {
    throw Error("Task dependency scratch directory is not privately owned");
  }
  return info;
}
async function syncDirectory(dir) {
  const handle = await fs.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
function assertBinding(binding) {
  if (
    typeof binding?.id !== "string" ||
    !binding.id ||
    binding.id.length > 256 ||
    !Number.isSafeInteger(binding.generation) ||
    binding.generation < 1 ||
    !/^[a-f0-9]{64}$/.test(binding.contextDigest) ||
    !/^[a-f0-9]{64}$/.test(binding.donorDigest)
  ) {
    throw Error("Invalid exact task dependency scratch binding");
  }
}
const ownerFile = (registry, token) => {
  if (!/^[a-f0-9-]{36}$/.test(token)) throw Error("Invalid task dependency scratch token");
  return path.join(registry, `${token}.json`);
};

export async function createOwnedTaskDependencyScratch({
  taskRoot,
  registry,
  binding,
  token = randomUUID(),
}) {
  assertBinding(binding);
  const task = await directory(taskRoot);
  if (inside(taskRoot, registry) || inside(registry, taskRoot) || taskRoot === registry)
    throw Error("Dependency scratch authority must be separate from the checkout");
  const recordDirectory = await directory(registry, true);
  const labPath = path.join(taskRoot, ".lab");
  await fs.mkdir(labPath, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const lab = await directory(labPath);
  if (lab.dev !== task.dev) throw Error("Dependency scratch must remain on the task volume");
  const ownerName = ownerFile(registry, token);
  if (await absent(ownerName)) throw Error("Exact dependency scratch owner already exists");
  const scratch = path.join(labPath, `dependency-scratch-${token}`);
  await fs.mkdir(scratch, { mode: 0o700 });
  const entry = await directory(scratch, true);
  const record = {
    version: 1,
    token,
    binding,
    taskRoot,
    scratch,
    task: identity(task),
    lab: identity(lab),
    registry: identity(recordDirectory),
    entry: identity(entry),
  };
  const handle = await fs.open(ownerName, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(record));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(registry);
  await syncDirectory(labPath);
  return { token, scratch };
}

async function readPrivateRecord(filename) {
  const file = await fs.open(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o777) !== 0o600 ||
      info.size > 8192
    )
      throw Error("Untrusted dependency scratch provenance");
    const buffer = Buffer.alloc(Number(info.size) + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const current = await file.stat();
    if (
      !same(await absent(filename), info) ||
      current.ctimeMs !== info.ctimeMs ||
      current.size !== info.size ||
      Buffer.byteLength(text) !== info.size
    )
      throw Error("Dependency scratch provenance changed");
    return text;
  } finally {
    await file.close();
  }
}

const readOwner = (registry, token) => readPrivateRecord(ownerFile(registry, token));

export function dependencyScratchContextDigest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function trustedSubsetPaths(entries) {
  const paths = new Set(Object.keys(entries));
  const directories = new Set();
  if (!paths.size) throw Error("Dependency scratch has no verified donor manifest");
  for (const name of paths) {
    const parts = name.split("/");
    if (
      path.isAbsolute(name) ||
      name.includes("\\") ||
      parts.some((part) => !part || part === "." || part === "..") ||
      !parts.slice(0, -1).includes("node_modules")
    ) {
      throw Error("Invalid dependency scratch donor path");
    }
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join("/"));
  }
  return { paths, directories };
}

async function verifySubset(entry, original, donor) {
  const { paths, directories } = trustedSubsetPaths(donor.entries);
  const found = Object.create(null);
  async function walk(parent) {
    for (const name of await fs.readdir(path.join(entry, parent))) {
      const relative = parent ? `${parent}/${name}` : name;
      const file = path.join(entry, relative);
      const info = await fs.lstat(file);
      if (info.dev !== original.dev || info.uid !== original.uid)
        throw Error("Foreign dependency scratch entry");
      if (info.isDirectory()) {
        if (!directories.has(relative) || (await fs.realpath(file)) !== file)
          throw Error("Unknown directory in dependency scratch");
        await walk(relative);
      } else {
        if (!paths.has(relative) || (!info.isSymbolicLink() && !info.isFile()))
          throw Error("Unknown data in dependency scratch");
        const expected = donor.entries[relative];
        if (
          info.isSymbolicLink() &&
          (typeof expected.link !== "string" ||
            path.isAbsolute(expected.link) ||
            !inside(entry, path.resolve(path.dirname(file), expected.link)))
        )
          throw Error("Unsafe dependency scratch link");
        found[relative] = expected;
      }
    }
  }
  await walk("");
  await verifyDependencyEntries(entry, found, donor.root);
}

/** Read-only inventory proof for whole-task retirement. The daemon owns admission;
 * this never adopts, renames, removes, or manufactures a scratch owner. */
export async function verifyOwnedTaskDependencyScratch({
  taskRoot,
  registry,
  token,
  binding,
  verifyDonor,
  assertWriterClosed,
  active,
  assertReclaimExclusive,
}) {
  assertBinding(binding);
  if (
    ![verifyDonor, assertWriterClosed, active, assertReclaimExclusive].every(
      (check) => typeof check === "function",
    )
  )
    throw Error("Task dependency scratch requires authoritative writer and consumer proof");
  await directory(registry, true);
  const raw = await readOwner(registry, token);
  const owner = JSON.parse(raw);
  const lab = path.join(taskRoot, ".lab");
  const scratch = path.join(lab, `dependency-scratch-${token}`);
  if (
    owner.version !== 1 ||
    owner.token !== token ||
    owner.taskRoot !== taskRoot ||
    owner.scratch !== scratch ||
    JSON.stringify(owner.binding) !== JSON.stringify(binding)
  )
    throw Error("Dependency scratch belongs to another attempt");
  if (await absent(path.join(registry, `${token}.reclaim.lock`)))
    throw Error("Dependency scratch reclamation is already pending");
  async function unchanged() {
    if ((await assertReclaimExclusive()) !== true || (await assertWriterClosed(binding)) !== true)
      throw Error("Dependency scratch writer closure or exclusive admission is unconfirmed");
    if (
      !same(await directory(taskRoot), owner.task) ||
      !same(await directory(lab), owner.lab) ||
      !same(await directory(registry, true), owner.registry) ||
      (await readOwner(registry, token)) !== raw ||
      !same(await directory(scratch, true), owner.entry)
    )
      throw Error("Dependency scratch parents or inode changed");
    if ((await active(scratch)) !== false) throw Error("Dependency scratch may be in use");
  }
  await unchanged();
  const donor = await verifyDonor(binding);
  if (
    donor.digest !== binding.donorDigest ||
    typeof donor.root !== "string" ||
    inside(taskRoot, donor.root) ||
    inside(donor.root, taskRoot) ||
    taskRoot === donor.root
  )
    throw Error("Dependency scratch donor authority changed");
  await verifySubset(scratch, await directory(scratch, true), donor);
  await unchanged();
}

async function openReclaimClaim({ lockPath, assertReclaimExclusive, lab, scratch, owner }) {
  let claim;
  let retained;
  try {
    claim = await fs.open(lockPath, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST" || !assertReclaimExclusive) throw error;
  }
  if (!claim) {
    if ((await assertReclaimExclusive()) !== true)
      throw Error("Dependency quarantine requires exclusive preparation admission");
    const before = await fs.lstat(lockPath);
    const bytes = await readPrivateRecord(lockPath);
    retained = JSON.parse(bytes);
    if (
      !retained ||
      Object.keys(retained).sort().join() !== "identity,owner,quarantine" ||
      typeof retained.quarantine !== "string" ||
      path.dirname(retained.quarantine) !== lab ||
      !/^\.dependency-quarantine-[A-Za-z0-9]{6}$/.test(path.basename(retained.quarantine)) ||
      !same(retained.owner, owner.entry) ||
      (await absent(scratch)) ||
      !same(await directory(retained.quarantine, true), retained.identity) ||
      JSON.stringify(await fs.readdir(retained.quarantine)) !== '["owned"]'
    )
      throw Error("Retained dependency quarantine identity changed");
    claim = await fs.open(lockPath, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!same(await claim.stat(), before) || (await readPrivateRecord(lockPath)) !== bytes)
        throw Error("Retained dependency quarantine claim changed");
    } catch (error) {
      await claim.close();
      throw error;
    }
  }
  return { claim, retained };
}

/** reclaim only with daemon-owned generation/closure/consumer evidence and fresh donor proof. */
export async function reclaimOwnedTaskDependencyScratch({
  taskRoot,
  registry,
  token,
  binding,
  verifyDonor,
  assertWriterClosed,
  active,
  assertReclaimExclusive,
  reclaim = (dir) => fs.rm(dir, { recursive: true }),
  retireOwner = false,
}) {
  assertBinding(binding);
  if (![verifyDonor, assertWriterClosed, active].every((check) => typeof check === "function"))
    throw Error("Task dependency scratch requires authoritative writer and consumer proof");
  await directory(registry, true);
  const raw = await readOwner(registry, token);
  const owner = JSON.parse(raw);
  const lab = path.join(taskRoot, ".lab");
  const scratch = path.join(lab, `dependency-scratch-${token}`);
  if (
    owner.version !== 1 ||
    owner.token !== token ||
    owner.taskRoot !== taskRoot ||
    owner.scratch !== scratch ||
    JSON.stringify(owner.binding) !== JSON.stringify(binding)
  )
    throw Error("Dependency scratch belongs to another attempt");
  const lockPath = path.join(registry, `${token}.reclaim.lock`);
  const { claim, retained } = await openReclaimClaim({
    lockPath,
    assertReclaimExclusive,
    lab,
    scratch,
    owner,
  });
  const lock = identity(await claim.stat());
  let release = !retained;
  async function verifyExclusiveAdmission() {
    if (retained && (await assertReclaimExclusive()) !== true)
      throw Error("Dependency quarantine requires exclusive preparation admission");
  }
  async function verify(entry) {
    await verifyExclusiveAdmission();
    if ((await assertWriterClosed(binding)) !== true)
      throw Error("Dependency scratch writer closure is unconfirmed");
    if (
      !same(await directory(taskRoot), owner.task) ||
      !same(await directory(lab), owner.lab) ||
      !same(await directory(registry, true), owner.registry) ||
      (await readOwner(registry, token)) !== raw
    )
      throw Error("Dependency scratch parents changed");
    const current = await directory(entry, true);
    if (!same(current, owner.entry) || current.dev !== owner.task.dev)
      throw Error("Dependency scratch inode changed");
    if ((await active(entry)) !== false)
      throw Object.assign(Error("Dependency scratch may be in use"), {
        code: "DEPENDENCY_SCRATCH_ACTIVE",
      });
    const donor = await verifyDonor(binding);
    if (
      donor.digest !== binding.donorDigest ||
      typeof donor.root !== "string" ||
      inside(taskRoot, donor.root) ||
      inside(donor.root, taskRoot) ||
      taskRoot === donor.root
    )
      throw Error("Dependency scratch donor authority changed");
    await verifySubset(entry, current, donor);
    if ((await assertWriterClosed(binding)) !== true)
      throw Error("Dependency scratch writer closure is unconfirmed");
    if ((await active(entry)) !== false)
      throw Object.assign(Error("Dependency scratch may be in use"), {
        code: "DEPENDENCY_SCRATCH_ACTIVE",
      });
    if (!same(await directory(entry, true), owner.entry))
      throw Error("Dependency scratch inode changed");
    await verifyExclusiveAdmission();
  }
  try {
    let quarantine, reserved, staged;
    if (retained) {
      quarantine = retained.quarantine;
      reserved = retained.identity;
      staged = path.join(quarantine, "owned");
    } else {
      await verify(scratch);
      quarantine = await fs.mkdtemp(path.join(lab, ".dependency-quarantine-"));
      reserved = await directory(quarantine, true);
      if (reserved.dev !== owner.task.dev) throw Error("Dependency quarantine changed volume");
      staged = path.join(quarantine, "owned");
      await claim.writeFile(
        JSON.stringify({ quarantine, identity: identity(reserved), owner: owner.entry }),
      );
      await claim.sync();
      await syncDirectory(registry);
      if (await absent(staged)) throw Error("Dependency quarantine is already occupied");
      release = false; // Any inconclusive post-claim state retains both the lock and data.
      await fs.rename(scratch, staged);
    }
    await verify(staged);
    if (!same(await directory(quarantine, true), reserved))
      throw Error("Dependency quarantine changed");
    await reclaim(staged);
    if (await absent(staged)) throw Error("Dependency scratch cleanup outcome is uncertain");
    await fs.rmdir(quarantine);
    await syncDirectory(lab);
    if (retireOwner) {
      if ((await readOwner(registry, token)) !== raw)
        throw Error("Dependency scratch owner changed before retirement");
      const from = ownerFile(registry, token);
      const history = path.join(registry, `${token}.reclaimed-${randomUUID()}.json`);
      await fs.link(from, history);
      await syncDirectory(registry);
      await fs.unlink(from);
      await syncDirectory(registry);
    }
    release = true;
    return true;
  } finally {
    await claim.close();
    if (release && same(await absent(lockPath), lock)) await fs.unlink(lockPath);
  }
}
