// Payload names identify outstanding work only. Deletion still requires a
// verified chain of released receipts under the archive retirement lease.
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
  producer,
  beforeStageRemoval,
  currentOnly = false,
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
  // Empty slots and receipts outlive their payload. Stop walking history once
  // every old payload has been visited, including ones busy on earlier runs.
  const names = ["Neko Agent.app", "candidate.app"];
  async function pendingPayloads() {
    const pending = new Set();
    async function dirs(parent) {
      const info = await stat(parent);
      if (!info) return [];
      if (!info.isDirectory() || (await fs.realpath(parent)) !== parent)
        throw Error("invalid payload root");
      return (await fs.readdir(parent, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    }
    const candidates = path.join(root, "candidates");
    for (const token of await dirs(candidates)) {
      if (token === current.token || !/^[a-f0-9]{32}$/.test(token)) continue;
      for (const name of names)
        if (await stat(path.join(candidates, token, name))) pending.add(token);
    }
    const versions = path.join(root, "versions");
    for (const version of await dirs(versions)) {
      if (!/^\d+\.\d+\.\d+$/.test(version)) continue;
      for (const slot of await dirs(path.join(versions, version))) {
        const token = /^\d+\.\d+\.\d+--([a-f0-9]{32})$/.exec(slot)?.[1];
        if (
          token &&
          token !== current.token &&
          (await stat(path.join(versions, version, slot, "candidate.zip")))
        )
          pending.add(token);
      }
    }
    return pending;
  }
  async function retire(link) {
    const { entry } = link;
    const isCurrent = entry.token === current.token;
    const slot = path.join(root, "candidates", entry.token);
    const apps = names.map((name) => path.join(slot, name));
    const present = await Promise.all(apps.map(stat));
    if (present.every(Boolean)) throw Error("ambiguous staged bundles");
    const app = apps[present[0] ? 0 : 1];
    const zip = path.join(root, installedVersionArchivePath(entry));
    const appStat = await stat(app),
      zipStat = isCurrent ? null : await stat(zip);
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
    if (isCurrent) {
      // Registration must be refreshed while the exact staged path still exists.
      await beforeStageRemoval(app);
    }
    await authorize();
    for (const check of proofs) await check();
    if (await stat(recovery)) throw Error("rollback appeared");
    if (saved) {
      await saved.assertReferenceUnchanged();
      await unchanged(zip, zipStat);
    }

    if (appStat) {
      if (isCurrent && (await inUse(app))) throw Error("in use");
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
    const liveFile = path.join(root, installedVersionArchivePath(current));
    const liveStat = await stat(liveFile);
    if (!liveStat) throw Error("missing current archive");
    const live = await checkZip(current, liveFile, liveStat);
    proofs.push(async () => {
      await live.assertReferenceUnchanged();
      await unchanged(liveFile, liveStat);
    });
    if (beforeStageRemoval) {
      stage = "installer";
      try {
        await retire(link);
      } catch (error) {
        summary.retained.push({ stage, reason: error.code ?? error.message });
      }
    }
    if (currentOnly) return summary;
    if (producer) {
      const { source, attemptId } = producer;
      if (path.basename(source) !== "source" || !/^attempt-[A-Za-z0-9]{6}$/.test(attemptId))
        throw Error("invalid signing producer");
      const state = path.join(
        path.dirname(source),
        "build-" + current.build + "-" + attemptId.slice(8),
      );
      const copy = path.join(state, "stapled", "Neko Agent.app");
      const copyStat = await stat(copy);
      if (copyStat) {
        stage = "stapled";
        try {
          const marker = path.join(state, "notary-and-staple.ok");
          if (
            (await fs.realpath(marker)) !== marker ||
            !(await fs.lstat(marker)).isFile() ||
            (await fs.readFile(marker, "utf8")).trim() !== current.build
          )
            throw Error("build marker mismatch");
          await checkApp(copy, copyStat, link);
          const bytes = await measure(copy);
          if (await inUse(copy)) throw Error("in use");
          await authorize();
          for (const check of proofs) await check();
          await unchanged(copy, copyStat);
          await fs.rm(copy, { recursive: true });
          summary.removed++;
          summary.bytes += bytes;
        } catch (error) {
          summary.retained.push({ stage, reason: error.code ?? error.message });
        }
      }
    }
    const pending = await pendingPayloads();
    while (pending.size && link.previous) {
      stage = "expired";
      const newer = link.entry;
      link = await released(link.previous, link.oldRevision);
      const { entry } = link;
      stage = entry.build;
      if (!older(entry.build, newer.build)) throw Error("unordered release");
      if (pending.delete(entry.token)) await retire(link);
    }
  } catch (error) {
    summary.retained.push({ stage, reason: error.code ?? error.message });
  }
  return summary;
}
