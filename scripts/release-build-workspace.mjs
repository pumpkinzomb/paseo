import { removeDisposableTree } from "./build-scratch.mjs";
// Only registered, disposable clones live here. The operator owns logs outside work/.
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify, isDeepStrictEqual as equal } from "node:util";
import { randomUUID } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { attemptInUse } from "./local-signing-attempts.mjs";

const exec = promisify(execFile);
const buildPattern = /^\d{8}\.\d+\.\d+$/;
const namePattern = /^build-(\d{8}\.\d+\.\d+)-[A-Za-z0-9]{6}$/;
const missing = (e) => e.code === "ENOENT";
const list = (dir) =>
  fs.readdir(dir).catch((e) => {
    if (missing(e)) return [];
    throw e;
  });
const stat = (p) =>
  fs.lstat(p, { bigint: true }).catch((e) => {
    if (missing(e)) return null;
    throw e;
  });

async function directory(p) {
  const s = await stat(p);
  if (
    !s?.isDirectory() ||
    s.uid !== BigInt(process.getuid()) ||
    s.mode & 0o022n ||
    (await fs.realpath(p)) !== p
  )
    throw Error("Untrusted release workspace");
  return [String(s.dev), String(s.ino)];
}
async function read(file) {
  const s = await stat(file);
  if (
    !s?.isFile() ||
    s.uid !== BigInt(process.getuid()) ||
    s.nlink !== 1n ||
    s.mode & 0o077n ||
    s.size > 131072n ||
    (await fs.realpath(file)) !== file
  )
    throw Error("Untrusted release workspace record");
  return JSON.parse(await fs.readFile(file, "utf8"));
}
async function save(dir, row) {
  if (!equal(await directory(dir), row.dir)) throw Error("Build directory changed");
  const tmp = path.join(dir, ".state-" + randomUUID());
  await fs.writeFile(tmp, JSON.stringify(row) + "\n", { flag: "wx", mode: 0o600, flush: true });
  await fs.rename(tmp, path.join(dir, "build.json"));
}

async function git(root, ...args) {
  return (
    await exec("/usr/bin/git", ["-C", root, ...args], {
      env: { PATH: "/usr/bin:/bin", LANG: "C", GIT_OPTIONAL_LOCKS: "0" },
      timeout: 15000,
      maxBuffer: 1024 * 1024,
    })
  ).stdout.trim();
}

async function hasLinkedWorktrees(dotGit) {
  const dir = path.join(dotGit, "worktrees");
  if (!(await stat(dir))) return false;
  await directory(dir);
  return (await list(dir)).length > 0;
}
async function disposable(work, row, repository) {
  const source = path.join(work, "source");
  if ((await list(work)).some((name) => !["source", "tmp"].includes(name))) return false;
  if (!(await stat(source))) return !row.source;
  const id = await directory(source);
  if (!equal(id, row.source) || id[0] !== row.work[0]) return false;
  // Never remove a linked worktree or a clone with local changes, another
  // worktree, a stash or a revision not saved in the registered repository.
  const dotGit = path.join(source, ".git");
  if (
    !(await stat(dotGit))?.isDirectory() ||
    (await hasLinkedWorktrees(dotGit)) ||
    (await stat(path.join(dotGit, "refs/stash"))) ||
    (await git(source, "for-each-ref", "--format=%(refname)", "refs/stash")) ||
    (await git(source, "status", "--porcelain", "--untracked-files=normal"))
  )
    return false;
  const head = await git(source, "rev-parse", "HEAD");
  if (!/^[a-f0-9]{40}$/.test(head) || row.head !== head) return false;
  await git(repository, "merge-base", "--is-ancestor", head, "HEAD");
  const lab = path.join(source, ".lab");
  if (await stat(lab)) {
    await directory(lab);
    if ((await list(lab)).some((name) => name !== "developer-id-attempts")) return false;
    const attempts = path.join(lab, "developer-id-attempts");
    if (await stat(attempts)) {
      await directory(attempts);
      if (
        (await list(attempts)).some(
          (name) =>
            !/^(?:reclaimed-pre-sign|retired-terminal)-attempt-[A-Za-z0-9]{6}\.json$/.test(name),
        )
      )
        return false;
    }
  }
  return true;
}

async function reclaim(dir, row, context) {
  const { placement, control, inUse = attemptInUse } = context;
  const work = path.join(dir, "work");
  const held = path.join(dir, ".retiring");
  async function check(file) {
    await control.assertHeld();
    await placement.assertCurrent();
    if (
      (await control.readActive()) ||
      !equal(await directory(dir), row.dir) ||
      !equal(await directory(file), row.work) ||
      !equal(await read(path.join(dir, "build.json")), row) ||
      process.cwd() === file ||
      process.cwd().startsWith(file + path.sep) ||
      (await inUse(file)) ||
      !(await disposable(file, row, placement.source.repository))
    )
      throw Error("Build in use, changed, or not disposable");
  }
  if (await stat(work)) {
    await check(work);
    if (await stat(held)) throw Error("Conflicting build retirement");
    await fs.rename(work, held);
  }
  try {
    await check(held);
  } catch (error) {
    if (!(await stat(work)) && equal(await directory(held), row.work)) await fs.rename(held, work);
    throw error;
  }
  await removeDisposableTree(held);
  await save(dir, { ...row, state: "reclaimed", outcome: row.state });
}

async function hasRetirementReceipt(context, home, dir, row) {
  if (!/^[a-f0-9]{32}$/.test(row.token)) return false;
  const receipt = path.join(
    home,
    ".paseo-installed",
    "published-scratch-retirements-v1",
    row.token + ".json",
  );
  if (!(await stat(receipt)) && context.resumePublished) {
    const work = path.join(dir, "work");
    const source = path.join(work, "source");
    if (!equal(await directory(work), row.work) || !equal(await directory(source), row.source))
      return false;
    await context.resumePublished(context.control, source, row);
  }
  if (!(await stat(receipt))) return false;
  const witness = await read(receipt);
  if (
    witness.kind !== "published-scratch-retirement" ||
    witness.artifact?.token !== row.token ||
    witness.artifact?.build !== row.build ||
    witness.artifact?.revision !== row.head
  )
    return false;
  return true;
}

// Runs under the same producer lease as preparation. No globbing of /tmp.
export async function sweepBuildWorkspaces(context) {
  const { placement, control, home = os.userInfo().homedir } = context;
  const parent = placement.scratchParent;
  await control.assertHeld();
  await placement.assertCurrent();
  if (await control.readActive()) return;
  for (const name of await list(parent)) {
    const match = namePattern.exec(name);
    if (!match) continue;
    const dir = path.join(parent, name);
    try {
      const row = await read(path.join(dir, "build.json"));
      if (
        row.schema !== 1 ||
        row.build !== match[1] ||
        row.project !== placement.source.projectId ||
        !equal(await directory(dir), row.dir) ||
        !["failed", "replayed", "verified", "tested", "preparing"].includes(row.state)
      )
        continue;
      // A newly acquired producer lease proves the previous run ended.
      // Never adopt an unfinished provisioner's unrecorded directory.
      if (row.state === "preparing" && (!row.source || !row.head)) continue;
      if (row.state === "verified" && !(await hasRetirementReceipt(context, home, dir, row)))
        continue;
      await reclaim(dir, row, context);
    } catch (error) {
      console.warn("Build retained:", name, error.message);
    }
  }
}

export async function withBuildWorkspace(context, provision, prepare) {
  const { placement, control, build } = context;
  if (!buildPattern.test(build)) throw Error("Expected a numeric Mac build version");
  await sweepBuildWorkspaces(context);
  if ((await control.readActive()) && context.verifyOnly)
    throw Error("Recover the interrupted release producer before running a test build");
  await placement.assertCurrent();
  await control.assertHeld();
  const dir = await fs.mkdtemp(path.join(placement.scratchParent, "build-" + build + "-"));
  const work = path.join(dir, "work");
  const logs = path.join(dir, "logs");
  const tmp = path.join(work, "tmp");
  const source = path.join(work, "source");
  for (const p of [work, logs, tmp]) await fs.mkdir(p, { mode: 0o700 });
  const row = {
    schema: 1,
    project: placement.source.projectId,
    build,
    dir: await directory(dir),
    work: await directory(work),
    state: "preparing",
  };
  await save(dir, row);
  let result;
  try {
    const root = await provision({
      scratchParent: work,
      producerRoot: source,
      logDir: logs,
      tmpdir: tmp,
    });
    if (root !== source) throw Error("Provision the disposable clone at the assigned producerRoot");
    await placement.assertProducer(root);
    if (!(await stat(path.join(root, ".git")))?.isDirectory())
      throw Error("Use a standalone clone, not a linked source worktree");
    row.source = await directory(root);
    row.head = await git(source, "rev-parse", "HEAD");
    await save(dir, row);
    result = await prepare(root, logs, tmp);
    const verified = result.state === "verified-in-isolated-scratch";
    if (verified) row.state = "verified";
    else if (result.state.startsWith("reused-")) row.state = "replayed";
    else row.state = result.state === "test-passed" ? "tested" : "failed";
    if (verified) row.token = result.approvalToken;
    return { ...result, buildDirectory: dir };
  } catch (error) {
    row.state = "failed";
    row.failure = String(error.message).slice(0, 1024);
    throw error;
  } finally {
    try {
      // A dependency install can fail after the clone was created but before
      // the provisioner returned. Require the same clean-clone proof in that case.
      if (!row.source && row.state === "failed" && (await stat(source))) {
        row.source = await directory(source);
        row.head = await git(source, "rev-parse", "HEAD").catch(() => null);
      }
      if (row.source && row.state === "verified") row.head = await git(source, "rev-parse", "HEAD");
      await save(dir, row);
      if (row.state !== "verified") await reclaim(dir, row, context);
    } catch (error) {
      console.warn("Build retained:", dir, error.message);
    }
  }
}
