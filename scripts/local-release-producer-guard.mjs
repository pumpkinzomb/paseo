// Fixed local Paseo product producer. The lock path does not depend on cwd,
// git worktree, release version or the selected producer volume.
import fs from "node:fs/promises";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

const mode = (s) => s.mode & 0o777n;
const inode = (s) => [String(s.dev), String(s.ino)];
const absent = (e) => e.code === "ENOENT";
const stat = (file) =>
  fs.lstat(file, { bigint: true }).catch((e) => {
    if (absent(e)) return null;
    throw e;
  });
const rootName = ".paseo-local-release-producer-v1";
const hash = (x) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const uid = () => BigInt(process.getuid());

async function requirePrivateRoot(dir) {
  const s = await stat(dir);
  if (
    !s?.isDirectory() ||
    s.uid !== uid() ||
    mode(s) !== 0o700n ||
    (await fs.realpath(dir)) !== dir
  )
    throw Error("Untrusted local release producer scope");
  return inode(s);
}

async function requireRecord(file) {
  const s = await stat(file);
  if (
    !s?.isFile() ||
    s.uid !== uid() ||
    s.nlink !== 1n ||
    mode(s) !== 0o600n ||
    (await fs.realpath(file)) !== file ||
    s.size > 65536n
  )
    throw Error("Untrusted local release producer record");
  return s;
}

async function read(dir, name) {
  const file = path.join(dir, name);
  if (!(await stat(file))) return null;
  const s = await requireRecord(file);
  const f = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!equal(inode(s), inode(await f.stat({ bigint: true }))))
      throw Error("Release producer record changed");
    const bytes = await f.readFile("utf8");
    if (!equal(inode(s), inode(await requireRecord(file))))
      throw Error("Release producer record replaced");
    return JSON.parse(bytes);
  } finally {
    await f.close();
  }
}

async function syncDir(dir) {
  const fd = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

async function write(dir, name, value) {
  const to = path.join(dir, name),
    tmp = path.join(dir, `.intent-${randomUUID()}`);
  const f = await fs.open(tmp, "wx", 0o600);
  try {
    await f.writeFile(JSON.stringify(value));
    await f.sync();
  } finally {
    await f.close();
  }
  if (await stat(to)) await requireRecord(to);
  await fs.rename(tmp, to);
  await syncDir(dir);
}

const stamp = /^\d{8}\.\d+\.\d+$/;
const semver = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const revision = /^[0-9a-f]{40}$/;
export function exactProducerJob(request) {
  if (
    !semver.test(request?.nextVersion) ||
    !stamp.test(request?.buildVersion) ||
    ![request?.nextRevision, request?.sourceTree, request?.predecessorRevision].every((v) =>
      revision.test(v),
    )
  )
    throw Error("Exact local producer input required");
  // Conflicting sources may not silently publish different bytes under the
  // same declared Apple build. Do not key on a random per-attempt token.
  return {
    namespace: "sh.paseo.local/arm64/Developer ID/3S673N48Y4",
    version: request.nextVersion,
    build: request.buildVersion,
    revision: request.nextRevision,
    tree: request.sourceTree,
    predecessor: request.predecessorRevision,
  };
}

export async function withLocalReleaseProducer(run) {
  return withProducerScope(await fs.realpath(os.userInfo().homedir), run);
}

/** Testable executor over a private physical home. Callers may not substitute
 * a scope when invoking the production release entry point. SQLite owns the
 * kernel lock; it is never deleted or age-stolen across PIDs/volumes. */
export async function withProducerScope(home, run) {
  const dir = path.join(home, rootName);
  await fs.mkdir(dir, { mode: 0o700 }).catch((e) => {
    if (e.code !== "EEXIST") throw e;
  });
  const identity = await requirePrivateRoot(dir);
  const file = path.join(dir, "lease.sqlite");
  try {
    await (await fs.open(file, "wx", 0o600)).close();
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const lockId = inode(await requireRecord(file));
  const db = new DatabaseSync(file);
  let held = false;
  try {
    db.exec("PRAGMA busy_timeout=0");
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (e) {
      if ([5, 6].includes(e.errcode) || /locked/i.test(e.message))
        throw Error(
          "Paseo local release producer is already running; no second build was started",
          { cause: e },
        );
      throw e;
    }
    held = true;
    const assertHeld = async () => {
      if (
        !held ||
        !equal(await requirePrivateRoot(dir), identity) ||
        !equal(inode(await requireRecord(file)), lockId)
      )
        throw Error("Exact local release producer lease changed");
    };
    const buildKey = (job) => hash([job.namespace, job.build]);
    const slot = (job) => `job-${buildKey(job)}.json`;
    const interruptedSlot = (job) => `interrupted-${buildKey(job)}.json`;
    const assertBuildNotRetained = async (job) => {
      if (await read(dir, interruptedSlot(job)))
        throw Error("Interrupted signing build number is retained; choose a different build number");
    };
    await assertHeld();
    return await run({
      assertHeld,
      async readActive() {
        await assertHeld();
        return read(dir, "active.json");
      },
      async setActive(value) {
        await assertHeld();
        if (value) await assertBuildNotRetained(value.job);
        return write(dir, "active.json", value);
      },
      async assertBuildNotRetained(job) {
        await assertHeld();
        await assertBuildNotRetained(job);
      },
      async retainInterruptedSigning(active) {
        await assertHeld();
        if (active.phase !== "signing" || !equal(active, await read(dir, "active.json")) ||
            (await read(dir, slot(active.job))))
          throw Error("Interrupted signing checkpoint changed or was already sealed");
        const name = interruptedSlot(active.job);
        const record = { schema: 1, reason: "interrupted-signing-no-release-proof", active };
        const previous = await read(dir, name);
        if (previous && !equal(previous, record))
          throw Error("Interrupted signing retention record changed");
        if (!previous) await write(dir, name, record);
        // The exact old checkpoint and build reservation survive in the journal.
        // If interrupted here, an explicit retry validates the same attempt again.
        await assertHeld();
        await write(dir, "active.json", null);
      },
      async listSealedJobs() {
        await assertHeld();
        const names = (await fs.readdir(dir)).filter((name) => /^job-[a-f0-9]{64}\.json$/.test(name));
        if (names.length > 1024) throw Error("Producer inventory exceeds cleanup budget");
        const results = [];
        for (const name of names) {
          const row = await read(dir, name);
          if (row?.schema !== 1 || name !== slot(row.job) || !row.producer?.owned?.binding?.request ||
              !equal(row.job, exactProducerJob(row.producer.owned.binding.request)))
            throw Error("Producer job inventory changed");
          results.push(row);
        }
        return results;
      },
      async readJob(job) {
        await assertHeld();
        const previous = await read(dir, slot(job));
        if (previous && !equal(previous.job, job))
          throw Error("Release build number already has a different committed source");
        return previous;
      },
      async sealJob(job, producer) {
        await assertHeld();
        await assertBuildNotRetained(job);
        const old = await read(dir, slot(job));
        if (old) {
          if (!equal(old, { schema: 1, job, producer }))
            throw Error("Release producer result changed");
          return;
        }
        await write(dir, slot(job), { schema: 1, job, producer });
      },
    });
  } finally {
    if (held) {
      held = false;
      db.exec("ROLLBACK");
    }
    db.close();
  }
}
