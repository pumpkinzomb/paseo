// Read-only dependency preflight; never installs or repairs a worktree.
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { dependencyInputs } from "./dev-update-dependencies.mjs";
import { readProjectDependencyReceipt } from "./project-dependency-preparation.mjs";

const exec = promisify(execFile);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const safeSegment = /^[A-Za-z0-9._@+-]+$/;
const localToolCaches = new Set([".cache", ".vite", ".vite-temp"]);
const readableError =
  "Managed task dependencies are not ready. Retry task setup with a verified project donor; source-only work can continue.";

function atOrInside(root, target) {
  const relative = path.relative(root, target);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}
function anyRelative(value) {
  if (
    typeof value !== "string" ||
    path.isAbsolute(value) ||
    value
      .split("/")
      .some(
        (segment) =>
          !segment ||
          segment === "." ||
          segment === ".." ||
          segment.includes("\\") ||
          segment.includes("\0"),
      )
  )
    throw Error("Invalid task-relative dependency path");
  return value;
}
async function fileInfo(file) {
  return fs.lstat(file).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}
async function assertPhysicalDirectory(root, directory) {
  const stat = await fs.lstat(directory);
  if (
    !atOrInside(root, directory) ||
    !stat.isDirectory() ||
    (await fs.realpath(directory)) !== directory
  )
    throw Error("Task dependency scope is missing, linked or outside the checkout");
}
function stableInputs(inputs) {
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs))
    throw Error("Task dependency inputs are missing");
  return JSON.stringify(
    Object.keys(inputs)
      .sort()
      .map((key) => [key, inputs[key]]),
  );
}
function collectPaths(entries) {
  const directories = new Set(),
    bins = new Set(),
    searchRoutes = new Map();
  function child(parent, name) {
    const allowed = searchRoutes.get(parent) ?? new Set();
    allowed.add(name);
    searchRoutes.set(parent, allowed);
  }
  for (const raw in entries) {
    const segments = anyRelative(raw).split("/");
    for (let index = 0; index < segments.length - 1; index++) {
      if (segments[index] !== "node_modules") continue;
      const search = segments.slice(0, index + 1).join("/");
      directories.add(search);
      const first = segments[index + 1];
      child(search, first);
      if ((first.startsWith("@") || first === ".bin") && segments[index + 2])
        child(segments.slice(0, index + 2).join("/"), segments[index + 2]);
      const packageEnd = index + (first.startsWith("@") ? 3 : 2);
      if (segments.length >= packageEnd && first !== ".bin" && !first.startsWith("."))
        directories.add(segments.slice(0, packageEnd).join("/"));
      if (first === ".bin" && segments.length === index + 3) bins.add(raw);
    }
  }
  return { directories, bins, searchRoutes };
}
async function assertOwnedRoute(
  root,
  relative,
  { executable = false, expected, allowDirectory = true } = {},
) {
  const file = path.join(root, relative);
  await assertPhysicalDirectory(root, path.dirname(file));
  const info = await fs.lstat(file);
  if (info.isSymbolicLink()) {
    const link = await fs.readlink(file);
    if (expected?.link !== link || path.isAbsolute(link))
      throw Error("Dependency route changed or is linked outside its ownership");
    const claimed = path.resolve(path.dirname(file), link);
    if (!atOrInside(root, claimed) || !atOrInside(root, await fs.realpath(file)))
      throw Error("Dependency resolves outside the exact task checkout");
  } else if (
    expected?.link !== undefined ||
    (allowDirectory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) ||
    (await fs.realpath(file)) !== file
  )
    throw Error("Dependency route does not match the physical task tree");
  const resolved = await fs.realpath(file);
  if (executable) {
    const payload = await fs.stat(resolved);
    if (!payload.isFile() || payload.nlink !== 1 || !(payload.mode & 0o111))
      throw Error("Task dependency executable is not private and executable");
  }
  return resolved;
}

async function assertOwnedSearchRoutes(root, routes) {
  for (const [relative, expected] of routes) {
    const directory = path.join(root, relative);
    await assertPhysicalDirectory(root, directory);
    for (const entry of await fs.readdir(directory)) {
      if (expected.has(entry)) continue;
      if (path.basename(directory) === "node_modules" && localToolCaches.has(entry)) {
        await assertPhysicalDirectory(root, path.join(directory, entry));
        continue;
      }
      throw Error("Unrecorded dependency target would change task-local tool resolution");
    }
  }
}

async function assertNoShadowRoots(root, scope, directories, inputs) {
  const starts = [
    scope,
    ...Object.keys(inputs)
      .filter((relative) => path.basename(relative) === "package.json")
      .map((relative) => path.dirname(path.join(root, anyRelative(relative)))),
  ];
  const checked = new Set();
  for (let directory of starts) {
    for (;;) {
      if (checked.has(directory)) break;
      checked.add(directory);
      const search = path.join(directory, "node_modules");
      if (!directories.has(path.relative(root, search)) && (await fileInfo(search)))
        throw Error(
          "A source directory has an unrecorded node_modules that could override the task",
        );
      if (directory === root) break;
      directory = path.dirname(directory);
    }
  }
}

async function findTool(root, scope, name, entries) {
  if (!safeSegment.test(name) || name === "." || name === "..")
    throw Error("Expected an exact local dependency binary name");
  let directory = scope;
  for (;;) {
    const rel = path.relative(root, path.join(directory, "node_modules", ".bin", name));
    if (entries[rel])
      return assertOwnedRoute(root, rel, {
        executable: true,
        allowDirectory: false,
        expected: entries[rel],
      });
    // An unfamiliar local tool can shadow a valid root tool, so do not skip it.
    if (await fileInfo(path.join(root, rel)))
      throw Error("Tool is not in the managed dependency receipt");
    if (directory === root) break;
    directory = path.dirname(directory);
  }
  throw Error("Tool is unavailable inside the managed task; ancestor PATH fallback is refused");
}

async function assertLocalPaseoDeclarations(root) {
  for (const [workspace, declaration] of [
    ["protocol", "dist/messages.d.ts"],
    ["client", "dist/index.d.ts"],
    ["server", "dist/server/server/daemon-instance.d.ts"],
  ]) {
    const expectedWorkspace = path.join(root, "packages", workspace);
    const packageLink = path.join(root, "node_modules", "@getpaseo", workspace);
    const file = path.join(expectedWorkspace, declaration);
    const resolved = await fs.realpath(packageLink).catch(() => null);
    const info = await fileInfo(file);
    if (
      resolved !== expectedWorkspace ||
      !info?.isFile() ||
      info.nlink !== 1 ||
      (await fs.realpath(file)) !== file
    )
      throw Error(
        "Task-owned Paseo declarations are missing or linked; build protocol/client/server in this checkout before typecheck",
      );
  }
}

function assertTaskReceipt(root, receipt) {
  if (
    receipt?.schemaVersion !== 1 ||
    receipt.root !== root ||
    !uuid.test(receipt.preparationId) ||
    !Number.isSafeInteger(receipt.generation) ||
    receipt.generation < 1 ||
    !receipt.entries ||
    typeof receipt.entries !== "object"
  )
    throw Error("Missing or foreign managed task dependency receipt");
}

async function requestedBins(root, bins, paseoTypecheck) {
  if (paseoTypecheck === true) {
    await assertLocalPaseoDeclarations(root);
    return [...new Set(["tsgo", ...bins])];
  }
  if (paseoTypecheck === "if-paseo") {
    const metadata = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
    const configPath = path.join(root, "paseo.json");
    const configFile = await fileInfo(configPath);
    if (
      metadata.name === "paseo" &&
      configFile?.isFile() &&
      (await fs.realpath(configPath)) === configPath
    ) {
      const config = JSON.parse(await fs.readFile(configPath, "utf8"));
      if (config.scripts?.typecheck?.command === "node ./scripts/task-typecheck.mjs")
        return [...new Set(["tsgo", "tsc", "concurrently", ...bins])];
    }
  }
  return bins;
}

/** Input from a server-verified receipt when used by runtime; local CLI binds
 * its own receipt to exact root/frozen inputs as a reproducibility preflight,
 * not an authorization decision. */
export async function verifyTaskDependencyPaths(
  root,
  receipt,
  { from = ".", bins = [], paseoTypecheck = false } = {},
) {
  await assertPhysicalDirectory(root, root);
  assertTaskReceipt(root, receipt);
  if (await fileInfo(path.join(root, ".managed-dependency-setup.lock")))
    throw Error("Managed dependency preparation is still running or awaiting writer closure");
  const scope = from === "." ? root : path.join(root, anyRelative(from));
  await assertPhysicalDirectory(root, scope);
  if (stableInputs(receipt.inputs) !== stableInputs(await dependencyInputs(root)))
    throw Error("Managed task frozen dependency inputs changed");
  const { directories, bins: receiptBins, searchRoutes } = collectPaths(receipt.entries);
  if (!directories.has("node_modules"))
    throw Error("Managed task has no receipt-owned local node_modules");
  await assertNoShadowRoots(root, scope, directories, receipt.inputs);
  await assertOwnedSearchRoutes(root, searchRoutes);
  for (const relative of directories) {
    const expected = receipt.entries[relative];
    await assertOwnedRoute(root, relative, {
      expected,
      // An exact sealed regular file can sit directly in node_modules; only
      // paths with no leaf entry represent physical parent/package directories.
      allowDirectory: !expected || expected.link !== undefined,
    });
  }
  for (const relative of receiptBins)
    await assertOwnedRoute(root, relative, {
      executable: true,
      allowDirectory: false,
      expected: receipt.entries[relative],
    });
  const requiredBins = await requestedBins(root, bins, paseoTypecheck);
  const tools = Object.fromEntries(
    await Promise.all(
      requiredBins.map(async (name) => [name, await findTool(root, scope, name, receipt.entries)]),
    ),
  );
  if (await fileInfo(path.join(root, ".managed-dependency-setup.lock")))
    throw Error("Managed dependency writer started during verification");
  return { root, from: path.relative(root, scope) || ".", binaries: tools };
}

export async function verifyTaskDependencies(root, options = {}) {
  const { stdout } = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: root });
  if (stdout.trim() !== root || (await fs.realpath(root)) !== root)
    throw Error("Run the dependency preflight from the exact physical task checkout root");
  const { value } = await readProjectDependencyReceipt(
    path.join(root, ".managed-dependencies.json"),
  );
  return verifyTaskDependencyPaths(root, value, options);
}
function parseArgs(args) {
  const output = { bins: [] };
  for (let index = 0; index < args.length; ) {
    const key = args[index++];
    if (key === "--paseo-typecheck" && output.paseoTypecheck === undefined) {
      output.paseoTypecheck = true;
      continue;
    }
    const value = args[index++];
    if (!value || value.startsWith("--"))
      throw Error("Use [--from RELATIVE_WORKSPACE] [--bin NAME]… [--paseo-typecheck]");
    if (key === "--from" && output.from === undefined) output.from = value;
    else if (key === "--bin") output.bins.push(value);
    else throw Error("Use [--from RELATIVE_WORKSPACE] [--bin NAME]… [--paseo-typecheck]");
  }
  return output;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]))
  (async () => {
    if (process.env.NODE_PATH)
      throw Error("Remove inherited NODE_PATH that can resolve another checkout");
    const result = await verifyTaskDependencies(process.cwd(), parseArgs(process.argv.slice(2)));
    console.log(JSON.stringify(result));
  })().catch((error) => {
    console.error(`${readableError}\n${error.message}`);
    process.exitCode = 1;
  });
