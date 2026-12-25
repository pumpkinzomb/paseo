// Disposable data only. Keep release evidence, sources and signed payloads outside this root.
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { attemptInUse } from "./local-signing-attempts.mjs";

const base = process.platform === "darwin" ? "/private/tmp" : os.tmpdir();
const defaultRoot = path.join(base, "nk-" + (process.getuid?.() ?? "local"));
const entry = /^([1-9]\d{0,8})-[a-zA-Z0-9]{6}$/;
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== "ESRCH";
  }
}

async function directory(dir) {
  const s = await fs.lstat(dir, { bigint: true });
  if (
    !s.isDirectory() ||
    (process.getuid && (s.uid !== BigInt(process.getuid()) || s.mode & 0o077n))
  )
    throw Error("Unsafe build scratch directory");
  return [s.dev, s.ino, s.birthtimeNs].join("-");
}

export async function withBuildScratch(
  kind,
  run,
  { root = defaultRoot, busy = attemptInUse } = {},
) {
  await fs.mkdir(root, { mode: 0o700 }).catch((e) => {
    if (e.code !== "EEXIST") throw e;
  });
  const identity = await directory(root);
  const checkRoot = async () => {
    if ((await directory(root)) !== identity) throw Error("Build scratch root replaced");
  };
  const release = async (name, expected) => {
    const dir = path.join(root, name);
    const receipt = dir + ".json";
    try {
      await checkRoot();
      const stat = await fs.lstat(receipt);
      if (!stat.isFile() || stat.size > 1024 || stat.nlink !== 1) return;
      const row = JSON.parse(await fs.readFile(receipt, "utf8"));
      if (
        row.version !== 1 ||
        row.name !== name ||
        row.root !== identity ||
        (expected && row.id !== expected)
      )
        return;
      const current = await directory(dir).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
      if (current !== undefined) {
        if (current !== row.id) return;
        if (await busy(dir)) {
          console.warn("Build scratch still in use", name);
          return;
        }
        await checkRoot();
        if ((await directory(dir)) !== row.id) return;
        await removeDisposableTree(dir);
      }
      await fs.unlink(receipt);
    } catch (e) {
      if (e.code !== "ENOENT") console.warn("Build scratch cleanup deferred", name, e.message);
    }
  };
  // Only live registrations, never deployment history. Interrupted owners are retried next run.
  for (const file of await fs.readdir(root)) {
    if (!file.endsWith(".json")) continue;
    const name = file.slice(0, -5);
    const match = entry.exec(name);
    if (match && !alive(Number(match[1]))) await release(name);
  }
  await checkRoot();
  const dir = await fs.mkdtemp(path.join(root, process.pid + "-"));
  const name = path.basename(dir);
  const id = await directory(dir);
  try {
    await fs.writeFile(
      dir + ".json",
      JSON.stringify({ version: 1, root: identity, id, name, kind }),
      { flag: "wx", mode: 0o600 },
    );
  } catch (e) {
    await fs.rmdir(dir);
    throw e;
  }
  try {
    return await run(dir);
  } finally {
    await release(name, id);
  }
}

// Call only after the registration, identity and open-file checks. Some macOS
// tool caches ship read-only app directories. Never chmod files or link targets.
export async function removeDisposableTree(root) {
  for (let repairs = 0; ; repairs++) {
    try {
      return await fs.rm(root, { recursive: true, maxRetries: 2 });
    } catch (err) {
      if (err.code !== "EACCES" || !err.path || repairs >= 128 || !process.getuid) throw err;
      const parent = path.dirname(err.path);
      const rel = path.relative(root, parent);
      if (rel.startsWith("..") || path.isAbsolute(rel) || (await fs.realpath(parent)) !== parent)
        throw err;
      const fd = await fs.open(
        parent,
        fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY,
      );
      try {
        const stat = await fd.stat();
        if (stat.uid !== process.getuid() || stat.mode & 0o200) throw err;
        await fd.chmod((stat.mode & 0o777) | 0o200);
      } finally {
        await fd.close();
      }
    }
  }
}
