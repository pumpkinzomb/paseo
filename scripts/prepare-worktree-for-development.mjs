import { readFile, lstat, realpath } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { configuredTaskPnpm } from "./task-pnpm.mjs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { prepareManagedWorktree } from "./prepare-managed-worktree.mjs";

const exists = (file) =>
  lstat(file).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );

export async function prepareDevelopmentWorktree(cwd, env, ports = {}) {
  if (env.PASEO_WORKTREE_DEPENDENCY_CONTEXT)
    return (ports.prepareManaged ?? prepareManagedWorktree)(env);
  const root = await realpath(cwd);
  if (!env.PASEO_WORKTREE_PATH || path.resolve(env.PASEO_WORKTREE_PATH) !== root)
    throw new Error("Run development setup from the registered task checkout.");
  if (!(await lstat(path.join(root, ".git"))).isFile())
    throw new Error("Development setup requires a separate Git worktree, not the source checkout.");
  const top = await realpath(
    execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
  );
  if (top !== root) throw new Error("Development setup must run at the worktree root.");
  if (await exists(path.join(root, ".managed-dependencies.json")))
    throw new Error("A managed receipt is present; verify it instead of installing over the tree.");
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const pinned = /^pnpm@(\d+\.\d+\.\d+)$/u.exec(manifest.packageManager ?? "");
  if (
    !pinned ||
    !(await lstat(path.join(root, "pnpm-lock.yaml"))).isFile() ||
    !(await lstat(path.join(root, "pnpm-workspace.yaml"))).isFile() ||
    (await exists(path.join(root, "package-lock.json")))
  )
    throw new Error("Paseo development setup needs its pinned pnpm workspace and lockfile.");
  const run = ports.run ?? (await configuredTaskPnpm(root, root, env));
  // No root prepare hook (which can rewrite the shared Git hooks). Rebuild
  // only the native runtime packages required by this project's dev tools.
  await run(["install", "--frozen-lockfile", "--ignore-scripts"]);
  await run([
    "rebuild",
    "esbuild",
    "node-pty",
    "sharp",
    "unrs-resolver",
    "@shopify/react-native-skia",
    "msgpackr-extract",
    "workerd",
    "fsevents",
  ]);
  return { mode: "project-pnpm", root };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  await prepareDevelopmentWorktree(process.cwd(), process.env);
