import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, release } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

// The staged tree becomes HEAD in the isolated release checkout. Never infer
// equivalence from branch names, mtimes or the pre-commit HEAD.
export function regressionKey(root, env, stage) {
  try {
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: root,
        env,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      }).trim();
    if (
      git("status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none")
        .split("\n")
        .some((line) => line && (!stage || line[1] !== " "))
    )
      return;
    git("diff", "--quiet", "--ignore-submodules=none");
    const tree = git("write-tree");
    if (!stage && tree !== git("rev-parse", "HEAD^{tree}")) return;
    const req = createRequire(join(root, "packages/server/package.json"));
    const version = req("vitest/package.json").version;
    if (
      version !==
      JSON.parse(readFileSync(join(root, "packages/server/package.json"), "utf8")).devDependencies
        .vitest
    )
      return;
    const hash = createHash("sha256").update(
      JSON.stringify([
        tree,
        process.version,
        release(),
        process.platform,
        process.arch,
        version,
        git("--version"),
        env.NEKO_TEST_CODEX_SANDBOX,
        env.NODE_OPTIONS,
        env.CI,
        env.TZ,
        env.NODE_ENV,
      ]),
    );
    for (const p of ["node_modules/.pnpm/lock.yaml", req.resolve("vitest/package.json")]) {
      hash.update(readFileSync(p.startsWith("/") ? p : join(root, p)));
    }
    for (const dir of ["", "packages/server"])
      for (const file of [".env", ".env.test", ".env.local", ".env.test.local"]) {
        const p = join(root, dir, file);
        if (existsSync(p)) hash.update(p.slice(root.length)).update(readFileSync(p));
      }
    return hash.digest("hex");
  } catch {
    return;
  }
}

// A single short-lived receipt per user. A miss always falls back to the
// normal server suite. Manual runs and hosted CI never consume it.
export function regressionReceipt({
  root,
  env,
  mode,
  cache = join(homedir(), "Library/Caches/NekoAgent/agent-tests"),
  now = Date.now,
}) {
  const none = { reuse: false, finish() {} };
  if (mode !== "record" && mode !== "release") return none;
  const record = mode === "record";
  const key = regressionKey(root, env, record);
  if (!key) return none;
  const file = join(cache, "last.json");
  try {
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    const dir = lstatSync(cache);
    if (!dir.isDirectory() || dir.uid !== process.getuid() || dir.mode & 0o077) return none;
    if (!record) {
      const stat = lstatSync(file);
      if (
        !stat.isFile() ||
        stat.uid !== dir.uid ||
        stat.nlink !== 1 ||
        stat.size > 512 ||
        stat.mode & 0o077
      )
        return none;
      const saved = JSON.parse(readFileSync(file, "utf8"));
      const age = now() - saved.time;
      return {
        ...none,
        reuse:
          saved.key === key && Number.isSafeInteger(saved.time) && age >= 0 && age < 6 * 3600000,
      };
    }
    rmSync(file, { force: true });
    return {
      reuse: false,
      finish(success) {
        if (!success || key !== regressionKey(root, env, true)) return;
        const tmp = join(cache, randomUUID() + ".tmp");
        try {
          writeFileSync(tmp, JSON.stringify({ key, time: now() }), { mode: 0o600, flag: "wx" });
          renameSync(tmp, file);
        } catch {
          console.warn("No reusable regression result written");
        } finally {
          try {
            rmSync(tmp, { force: true });
          } catch {
            /* non-fatal cache cleanup */
          }
        }
      },
    };
  } catch {
    return none;
  }
}
