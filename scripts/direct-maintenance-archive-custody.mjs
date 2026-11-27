// Release-operator component. No offer, approval, app, or daemon mutation.
// The trusted fixed adapter supplies the authenticated, already-finalized
// maintenance proof and shared provision/archive fence; not a caller CLI.
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import {
  installedVersionEntry,
  installedVersionArchivePath,
} from "./installed-version-catalog.mjs";
import { promoteInstalledVersionArchive } from "./installed-version-promotion.mjs";

const missing = (error) => error?.code === "ENOENT";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const id = ({ dev, ino }) => ({ dev: String(dev), ino: String(ino) });

async function record(file) {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const h = await fs.open(file, flags).catch((error) => {
    if (!missing(error)) throw error;
  });
  if (!h) return null;
  try {
    const s = await h.stat({ bigint: true });
    if (
      !s.isFile() ||
      s.mode !== 0o100600n ||
      s.uid !== BigInt(process.getuid()) ||
      s.nlink !== 1n ||
      s.size > 65536n ||
      (await fs.realpath(file)) !== file
    )
      throw Error("Unsafe direct maintenance archive record");
    const bytes = await h.readFile();
    const end = await fs.lstat(file, { bigint: true });
    if (
      !equal(id(s), id(end)) ||
      s.mtimeNs !== end.mtimeNs ||
      s.ctimeNs !== end.ctimeNs ||
      s.size !== BigInt(bytes.length)
    )
      throw Error("Direct maintenance archive record changed");
    return { value: JSON.parse(bytes), sha256: digest(bytes), ...id(s) };
  } finally {
    await h.close();
  }
}

async function syncDir(dir) {
  const h = await fs.open(
    dir,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
  );
  try {
    await h.sync();
  } finally {
    await h.close();
  }
}

async function writeExclusive(file, value) {
  const temporary = path.join(path.dirname(file), ".direct-archive-" + randomUUID());
  const h = await fs.open(temporary, "wx", 0o600);
  try {
    try {
      await h.writeFile(JSON.stringify(value));
      await h.sync();
    } finally {
      await h.close();
    }
    await fs.link(temporary, file);
  } finally {
    await fs.unlink(temporary);
    await syncDir(path.dirname(file));
  }
}

/**
 * Adopt, never republish. Only the immutable archive reference changes.
 * A previous exact promotion can be resumed after losing the operator, and
 * a completed adoption can be read back with no producer source mounted.
 */
export async function adoptFinalizedDirectMaintenanceArchive(proof, ports) {
  const { deploymentRoot, deploymentIdentity, artifact: value, sourceFile, sourceIdentity } = proof;
  const artifact = installedVersionEntry(value);
  if (
    !path.isAbsolute(deploymentRoot) ||
    path.basename(deploymentRoot) !== ".paseo-installed" ||
    !/^[a-f0-9]{64}$/.test(proof.maintenanceDigest ?? "") ||
    !deploymentIdentity
  )
    throw Error("Invalid exact direct maintenance archive scope");
  const archiveRelativePath = installedVersionArchivePath(artifact);
  const canonicalPath = path.join(deploymentRoot, archiveRelativePath);
  const slot = path.dirname(canonicalPath);
  const ownerPath = path.join(slot, "owner-v1.json");
  const refs = path.join(deploymentRoot, "version-references-v1");
  const referencePath = path.join(refs, artifact.token + ".json");
  const referenceValue = {
    schemaVersion: 1,
    kind: "installed-version-reference",
    artifact,
  };
  const assertCurrent = async () => {
    if ((await ports.assertFinalized(proof)) !== true)
      throw Error("No exact finalized installed direct update");
    const info = await fs.lstat(deploymentRoot, { bigint: true });
    if (
      !equal(id(info), deploymentIdentity) ||
      (await fs.realpath(deploymentRoot)) !== deploymentRoot
    )
      throw Error("Direct maintenance deployment root changed");
    return true;
  };
  await assertCurrent();
  return ports.withAdoptionFence(artifact.token, assertCurrent, async (assertHeld) => {
    await assertHeld();
    await assertCurrent();
    let ref = await record(referencePath);
    if (ref && !equal(ref.value, referenceValue))
      throw Error("Conflicting installed version archive reference");
    let owner = await record(ownerPath);
    if (!owner) {
      if (ref) throw Error("Existing installed reference has no archive owner");
      if (!path.isAbsolute(sourceFile ?? "") || !sourceIdentity)
        throw Error("Exact signed producer archive unavailable");
      await assertHeld();
      await assertCurrent();
      await promoteInstalledVersionArchive({
        deploymentRoot,
        deploymentIdentity,
        sourceFile,
        sourceIdentity,
        artifact,
      });
      owner = await record(ownerPath);
    }
    const slotInfo = await fs.lstat(slot, { bigint: true });
    const archiveIdentity = owner?.value.archiveIdentity;
    if (
      !archiveIdentity ||
      !equal(owner.value, {
        schemaVersion: 1,
        kind: "installed-version-archive",
        artifact,
        archiveRelativePath,
        deploymentIdentity,
        slotIdentity: id(slotInfo),
        archiveIdentity,
      })
    )
      throw Error("Direct maintenance version archive owner changed");
    await ports.verifyVersionArchivePayload(slot, artifact, archiveIdentity);
    await assertHeld();
    await assertCurrent();
    if (!equal(await record(ownerPath), owner)) throw Error("Staged archive owner changed");
    if (!ref) {
      await fs.mkdir(refs, { mode: 0o700 }).catch((error) => {
        if (error?.code !== "EEXIST") throw error;
      });
      const info = await fs.lstat(refs, { bigint: true });
      if (
        !info.isDirectory() ||
        info.mode !== 0o40700n ||
        info.uid !== BigInt(process.getuid()) ||
        String(info.dev) !== deploymentIdentity.dev ||
        (await fs.realpath(refs)) !== refs
      )
        throw Error("Untrusted direct maintenance reference directory");
      await assertHeld();
      await assertCurrent();
      if (!equal(id(info), id(await fs.lstat(refs, { bigint: true }))))
        throw Error("Direct maintenance reference directory changed");
      await writeExclusive(referencePath, referenceValue);
      ref = await record(referencePath);
    }
    if (!equal(ref?.value, referenceValue))
      throw Error("Direct maintenance archive reference changed");
    const latest = await ports.resolveInstalledVersionArchive({
      updaterRoot: deploymentRoot,
      deploymentIdentity,
      expected: artifact,
    });
    if (
      latest.storage !== "versioned" ||
      latest.directory !== slot ||
      !equal(latest.archiveIdentity, archiveIdentity)
    )
      throw Error("Direct maintenance archive readback changed");
    await latest.assertReferenceUnchanged();
    await assertHeld();
    await assertCurrent();
    return {
      artifact,
      canonicalPath,
      archiveIdentity,
      deploymentIdentity,
      reference: { dev: ref.dev, ino: ref.ino, sha256: ref.sha256 },
      review: proof.maintenanceDigest,
    };
  });
}
