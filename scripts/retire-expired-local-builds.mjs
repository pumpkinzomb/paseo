// Called only after publication under the retirement lease. Follow a fixed
// number of released edges, never enumerate the deployment or project trees.
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import {
  installedVersionArchivePath,
  installedVersionEntry,
} from "./installed-version-catalog.mjs";

async function stat(file) {
  return fs.lstat(file, { bigint: true }).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}
function older(a, b) {
  const right = b.split(".").map(Number);
  for (const [i, n] of a.split(".").map(Number).entries()) {
    if (n !== right[i]) return n < right[i];
  }
  return false;
}
async function unchanged(file, before) {
  const after = await stat(file);
  if (
    !after ||
    after.ino !== before.ino ||
    after.dev !== before.dev ||
    after.ctimeNs !== before.ctimeNs ||
    (await fs.realpath(file)) !== file
  )
    throw Error("payload changed");
}

export async function retireExpiredLocalBuilds({
  root,
  current,
  digest,
  record,
  resolveArchive,
  authorize,
  verifyApp,
  inUse,
  measure,
}) {
  const summary = { removed: 0, bytes: 0, retained: [] };
  const seen = new Set();
  const proofs = [];
  async function read(file) {
    const item = await record(file);
    proofs.push(async () => {
      if (!equal((await record(file)).id, item.id)) throw Error("receipt changed");
    });
    return item;
  }
  async function released(token, revision) {
    if (!/^[a-f0-9]{32}$/.test(token) || seen.has(token)) throw Error("invalid release chain");
    seen.add(token);
    const control = path.join(root, "maintenance-transactions-v1", token);
    const plan = await read(path.join(control, "approved-plan.json"));
    const receipt = await read(path.join(control, "journal", "11-released.json"));
    const { approval, candidate, previous } = plan.value;
    const entry = installedVersionEntry(
      (await read(path.join(root, "version-references-v1", token + ".json"))).value.artifact,
    );
    if (
      receipt.value.phase !== "released" ||
      receipt.value.digest !== plan.id.sha256 ||
      (token === current.token && (digest !== plan.id.sha256 || !equal(entry, current))) ||
      approval.capability.token !== token ||
      approval.capability.nextRevision !== revision ||
      candidate.revision !== revision ||
      candidate.version !== entry.version ||
      entry.token !== token ||
      entry.revision !== revision ||
      entry.sha256 !== approval.candidateDigest ||
      entry.sha512 !== approval.zipSha512
    )
      throw Error("release identity mismatch");
    return {
      entry,
      previous: previous?.token,
      oldRevision: approval.capability.oldRevision,
      asar: candidate.asarSha256,
    };
  }
  async function archive(entry) {
    const resolved = await resolveArchive(entry);
    if (resolved.storage !== "versioned" || !equal(entry, resolved.artifact))
      throw Error("archive not verified");
    return resolved;
  }
  async function checkZip(entry, zip, zipStat) {
    const saved = zipStat ? await archive(entry) : null;
    if (
      saved &&
      (!zipStat.isFile() ||
        zipStat.nlink !== 1n ||
        saved.directory !== path.dirname(zip) ||
        saved.archiveIdentity.ino !== String(zipStat.ino) ||
        saved.archiveIdentity.dev !== String(zipStat.dev))
    )
      throw Error("archive moved");
    return saved;
  }
  async function checkApp(app, appStat, link) {
    if (appStat) {
      if (
        !appStat.isDirectory() ||
        appStat.uid !== BigInt(process.getuid()) ||
        (await fs.realpath(app)) !== app
      )
        throw Error("unsafe bundle");
      await verifyApp(app);
      const asar = path.join(app, "Contents/Resources/app.asar");
      if ((await fs.realpath(asar)) !== asar) throw Error("unsafe bundle contents");
      const hash = createHash("sha256");
      const handle = await fs.open(asar, "r");
      try {
        for await (const part of handle.createReadStream({ autoClose: false })) hash.update(part);
      } finally {
        await handle.close();
      }
      if (hash.digest("hex") !== link.asar) throw Error("bundle changed");
    }
  }
  async function retire(link) {
    const { entry } = link;
    const slot = path.join(root, "candidates", entry.token);
    const app = path.join(slot, "candidate.app");
    const zip = path.join(root, installedVersionArchivePath(entry));
    const appStat = await stat(app),
      zipStat = await stat(zip);
    if (!appStat && !zipStat) return;
    const recovery = path.join(root, "offline-rollbacks-v1", entry.token);
    if (await stat(recovery)) {
      summary.retained.push({ stage, reason: "offline rollback" });
      return;
    }
    const saved = await checkZip(entry, zip, zipStat);
    await checkApp(app, appStat, link);
    const bytes = appStat ? await measure(app) : 0;
    if ((appStat && (await inUse(app))) || (zipStat && (await inUse(zip)))) {
      summary.retained.push({ stage, reason: "in use" });
      return;
    }
    await authorize();
    for (const check of proofs) await check();
    if (await stat(recovery)) throw Error("rollback appeared");
    if (saved) {
      await saved.assertReferenceUnchanged();
      await unchanged(zip, zipStat);
    }

    if (appStat) {
      await unchanged(app, appStat);
      await fs.rm(app, { recursive: true });
      summary.removed++;
      summary.bytes += bytes;
    }
    if (zipStat) {
      await unchanged(zip, zipStat);
      await fs.unlink(zip);
      summary.removed++;
      summary.bytes += Number(zipStat.size);
    }
  }
  let stage = "current";
  try {
    let link = await released(current.token, current.revision);
    if (!link.previous) return summary;
    stage = "rollback";
    link = await released(link.previous, link.oldRevision);
    if (!older(link.entry.build, current.build)) throw Error("unordered rollback");
    const rollbackFile = path.join(root, installedVersionArchivePath(link.entry));
    const rollbackStat = await stat(rollbackFile);
    if (!rollbackStat) throw Error("missing rollback archive");
    const rollback = await checkZip(link.entry, rollbackFile, rollbackStat);
    proofs.push(async () => {
      await rollback.assertReferenceUnchanged();
      await unchanged(rollbackFile, rollbackStat);
    });
    // One newly expired build and two opportunities to retry busy predecessors.
    for (let i = 0; i < 3 && link.previous; i++) {
      stage = "expired";
      const newer = link.entry;
      link = await released(link.previous, link.oldRevision);
      const { entry } = link;
      stage = entry.build;
      if (!older(entry.build, newer.build)) throw Error("unordered release");
      await retire(link);
    }
  } catch (error) {
    summary.retained.push({ stage, reason: error.code ?? error.message });
  }
  return summary;
}
