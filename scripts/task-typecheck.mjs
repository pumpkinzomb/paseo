// The Paseo checkout's own typecheck command. Ordinary directories preserve
// npm's existing behavior; managed worktrees cannot inherit stale dependencies.
import fs from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { verifyTaskDependencies } from "./verify-task-dependencies.mjs";
import { readProjectDependencyReceipt } from "./project-dependency-preparation.mjs";

const exec = promisify(execFile);
const taskName = /^task-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const bootstrapTools = ["tsgo", "tsc", "concurrently"];

async function present(file) {
  return fs.lstat(file).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function isManaged(root) {
  const gitFile = await present(path.join(root, ".git"));
  if (gitFile?.isFile() && taskName.test(path.basename(root))) {
    const { stdout } = await exec("git", ["rev-parse", "--absolute-git-dir"], { cwd: root });
    const admin = stdout.trim();
    if (path.isAbsolute(admin) && (await present(path.join(admin, "paseo/worktree.json"))))
      return true;
  }
  const receipt = path.join(root, ".managed-dependencies.json");
  if (!(await present(receipt))) return false;
  const { value } = await readProjectDependencyReceipt(receipt);
  // The development lab's older CoW receipts do not represent a native
  // registered task and preserve their preexisting typecheck behavior.
  return value.generation !== undefined;
}

function taskEnvironment(root, env) {
  const output = { ...env };
  delete output.NODE_PATH;
  delete output.NODE_OPTIONS;
  const taskBins = path.join(root, "node_modules", ".bin");
  const key = Object.keys(output).find((item) => item.toLowerCase() === "path") ?? "PATH";
  const inherited = (output[key] ?? "").split(path.delimiter).filter((item) => {
    if (!path.isAbsolute(item)) return false;
    if (!item.split(path.sep).includes("node_modules")) return true;
    return item === taskBins;
  });
  output[key] = [...new Set([taskBins, ...inherited])].join(path.delimiter);
  return output;
}

function runNpm(root, script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.platform === "win32" ? "npm.cmd" : "npm", ["run", script], {
      cwd: root,
      env,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(Error(`Task ${script} failed`));
    });
  });
}

export async function typecheckTaskCheckout(
  root,
  { detect = isManaged, verify = verifyTaskDependencies, run = runNpm, env = process.env } = {},
) {
  if (!(await detect(root))) {
    await run(root, "typecheck", env);
    return;
  }
  const managedEnv = taskEnvironment(root, env);
  await verify(root, { bins: bootstrapTools });
  await run(root, "build:server", managedEnv);
  await verify(root, { bins: bootstrapTools, paseoTypecheck: true });
  await run(root, "typecheck", managedEnv);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  if (process.argv.length !== 2) {
    console.error("Run node scripts/task-typecheck.mjs from the assigned checkout root");
    process.exitCode = 1;
  } else {
    typecheckTaskCheckout(process.cwd()).catch((error) => {
      console.error(
        "Task typecheck could not complete. Check Setup if task dependency preparation has not finished.",
      );
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
