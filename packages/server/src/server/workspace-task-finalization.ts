import {
  taskIntegration,
  removeIntegratedBranch,
  resumeBranchRemoval,
} from "./task-integration.js";
import { taskIntegrationRef } from "../utils/worktree-base-ref.js";
import { TASK_IN_USE } from "./task-process-consumers.js";
import { inspectTaskArtifacts } from "@getpaseo/plugin/server";
import { outputSnapshot, verifiedNodeCache } from "./task-output-review.js";
import { viteOutput } from "./task-vite-output.js";
import { cargoCache } from "./task-build-output.js";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  realpath,
  readFile,
  open,
  readdir,
  mkdtemp,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import path from "node:path";
import { revision, matchesCompletionScope, retainedTaskConfig } from "./task-cleanup-evidence.js";
import type {
  WorkspaceTaskFinalization,
  WorkspaceTaskCompletion,
  WorkspaceTaskCompletionReview,
  WorkspaceTaskFinalizationPreview,
} from "@getpaseo/protocol/messages";
import {
  createPersistedWorkspaceRecord,
  type WorkspaceRegistry,
  type PersistedWorkspaceRecord,
  type ManagedDependencyPreparation,
} from "./workspace-registry.js";
import { assertWorkspaceTaskStorage } from "./project-worktree-volume.js";
import { DevelopmentReview, repository } from "./development-review.js";
import { runGitCommand } from "../utils/run-git-command.js";
import type { WorkspaceTaskFinalizationGate } from "./workspace-task-finalization-gate.js";
import type { TaskOwnership } from "./workspace-task-owner.js";
import { readTaskDependencyReceipt } from "./workspace-managed-dependencies.js";

export interface TaskFinalizationAgents {
  ids: string[];
  revision: string;
}
export interface TaskFinalizationDependencies {
  notifyReview?(
    review: WorkspaceTaskCompletionReview,
    workspaceId: string,
    current: () => Promise<boolean>,
  ): Promise<void>;
  serverId: string;
  registry: WorkspaceRegistry;
  gate: WorkspaceTaskFinalizationGate;
  /** Without a configured release root retain the stricter legacy gate. */
  releaseRepository?: string;
  appliedRevision(): Promise<string>;
  reportCompletion?(event: {
    workspaceId: string;
    state: WorkspaceTaskCompletion["state"];
    attempts: number;
    reason?: string;
    nextAttemptAt?: string;
  }): void;
  owner(record: PersistedWorkspaceRecord): Promise<TaskOwnership>;
  agents(workspaceId: string): Promise<TaskFinalizationAgents>;
  assertIdle(record: PersistedWorkspaceRecord, ids: readonly string[]): Promise<void>;
  closeIdle(ids: readonly string[], current: () => boolean): Promise<void>;
  assertNoConsumers(root: string): Promise<void>;
  validateManagedDependencyReceipt?(root: string): Promise<string>;
  validateFailedDependencyScratch?(root: string): Promise<void>;
  exclusive<T>(workspaceId: string, operation: () => Promise<T>): Promise<T>;
  archive(workspaceId: string): Promise<void>;
  cleanNativeWorkerSessions?(workspaceId: string, agentIds: readonly string[]): Promise<string[]>;
  purgeWorkerRecords?(workspaceId: string, agentIds: readonly string[]): Promise<void>;
}
/** Empty never-started tasks need verified creator provenance, not invented session records. */
function assertTaskSessionEvidence(agents: TaskFinalizationAgents, ownership: TaskOwnership) {
  if (!agents.ids.length && ownership.proof !== "creator-and-parent-evidence")
    throw new Error("Task session evidence is unavailable");
}

interface Preview {
  principal: object;
  expires: number;
  task: WorkspaceTaskFinalization;
  recordRevision: string;
  agents: TaskFinalizationAgents;
  activity: number;
}
function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
// Background reconciliation can record a failed attempt while an agent inspects
// outputs. Compare all durable evidence, ignoring only retry bookkeeping.
function reviewRevision(completion: WorkspaceTaskCompletion | undefined) {
  if (!completion || completion.state === "retired" || completion.state === "invalidated")
    return null;
  const {
    attempts: _attempts,
    nextAttemptAt: _next,
    reason: _reason,
    state: _state,
    ...evidence
  } = completion;
  return digest(evidence);
}
function pendingReview(record: PersistedWorkspaceRecord, review: WorkspaceTaskCompletionReview) {
  return (
    record.taskCompletionReview?.id === review.id &&
    record.taskCompletionReview.state === "review-needed" &&
    record.taskCompletionReview.notification === "pending" &&
    record.developmentEvidence?.id === review.evidenceId &&
    (!record.taskCompletion || record.taskCompletion.state === "invalidated")
  );
}
async function git(cwd: string, ...args: string[]) {
  const result = await runGitCommand(args, {
    cwd,
    envOverlay: { GIT_OPTIONAL_LOCKS: "0" },
    maxOutputBytes: 4 * 1024 * 1024,
  });
  if (result.exitCode || result.truncated) throw new Error(`Task Git check failed: ${args[0]}`);
  return result.stdout.trim();
}
async function absent(file: string) {
  try {
    await lstat(file);
    return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return true;
    throw error;
  }
}
class IgnoredTaskDataError extends Error {
  constructor(
    readonly blockers: string[],
    readonly paths: string[],
  ) {
    super(blockers.join("; "));
  }
}
async function generatedFile(
  root: string,
  name: string,
  whole = false,
  inspect?: (bytes: Buffer) => void,
) {
  const file = path.join(root, name),
    f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await f.stat();
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.uid !== process.getuid?.() ||
      before.mode & 0o022 ||
      before.size > 16 * 1024 * 1024 ||
      (await realpath(file)) !== file
    )
      throw Error("Unsafe generated task output: " + name);
    const prefix = Buffer.alloc(Math.min(before.size, 512));
    await f.read(prefix, 0, prefix.length, 0);
    const bytes = whole ? await f.readFile() : prefix;
    inspect?.(bytes);
    const text = bytes.toString("utf8"),
      after = await f.stat(),
      named = await lstat(file);
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      named.dev !== after.dev ||
      named.ino !== after.ino ||
      named.nlink !== 1
    )
      throw Error("Generated task output changed: " + name);
    return text;
  } finally {
    await f.close();
  }
}
async function generatedDirectory(
  root: string,
  name: string,
  allowed: ReadonlySet<string>,
  verifiedSubtrees: ReadonlySet<string> = new Set(),
) {
  const dir = path.join(root, name),
    info = await lstat(dir);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o022 ||
    (await realpath(dir)) !== dir
  )
    throw Error("Unsafe generated task directory: " + name);
  for (const child of await readdir(dir)) {
    const relative = path.posix.join(name, child),
      stat = await lstat(path.join(root, relative));
    if (stat.isDirectory()) {
      if (verifiedSubtrees.has(relative)) continue;
      if (![...allowed].some((file) => file.startsWith(relative + "/")))
        throw Error("Unknown generated task data: " + relative);
      await generatedDirectory(root, relative, allowed, verifiedSubtrees);
    } else {
      if (!allowed.has(relative)) throw Error("Unknown generated task data: " + relative);
      await generatedFile(root, relative);
    }
  }
}
async function compilerCacheOutput(
  root: string,
  name: string,
  packageName: string,
  tracked: (name: string) => Promise<string>,
) {
  const config = JSON.parse(await tracked(`packages/${packageName}/tsconfig.json`)),
    base = JSON.parse(await tracked("tsconfig.base.json"));
  if (
    config.extends !== "../../tsconfig.base.json" ||
    base.compilerOptions?.incremental !== true ||
    config.compilerOptions?.outDir !== "./dist" ||
    config.compilerOptions?.rootDir !== "./src" ||
    config.compilerOptions.tsBuildInfoFile !== undefined
  )
    throw Error("Compiler output provenance changed: " + name);
  let value;
  try {
    value = JSON.parse(await generatedFile(root, name, true));
  } catch {
    throw Error("Unsafe compiler cache must be reviewed: " + name);
  }
  if (typeof value.version !== "string" || !/^\d+\./.test(value.version))
    throw Error("Invalid compiler cache output: " + name);
  return true;
}
async function expoBuildOutput(
  root: string,
  name: string,
  tracked: (name: string) => Promise<string>,
) {
  const pkg = JSON.parse(await tracked("packages/expo-two-way-audio/package.json"));
  const config = JSON.parse(
    (await tracked("packages/expo-two-way-audio/tsconfig.json")).replace(
      /^\/\/ @generated by expo-module-scripts\r?\n/,
      "",
    ),
  );
  if (
    pkg.scripts?.build !== "tsc" ||
    pkg.main !== "build/index.js" ||
    config.extends !== "expo-module-scripts/tsconfig.base" ||
    config.compilerOptions?.outDir !== "./build" ||
    JSON.stringify(config.include) !== '["./src"]'
  )
    throw Error("Expo compiler output provenance changed");
  const sources = (await git(root, "ls-files", "-z", "--", "packages/expo-two-way-audio/src"))
    .split("\0")
    .filter(Boolean);
  const expected = new Set<string>();
  for (const source of sources) {
    if (!/\.tsx?$/.test(source) || source.endsWith(".d.ts")) continue;
    const stem = source
      .replace("packages/expo-two-way-audio/src/", "packages/expo-two-way-audio/build/")
      .replace(/\.tsx?$/, "");
    for (const extension of [".js", ".js.map", ".d.ts", ".d.ts.map"])
      expected.add(stem + extension);
  }
  if (!expected.size) throw Error("Expo compiler has no tracked source outputs");
  await generatedDirectory(root, name.slice(0, -1), expected);
  return true;
}
async function vitestAttachments(root: string, tracked: (name: string) => Promise<string>) {
  const pkg = JSON.parse(await tracked("packages/app/package.json"));
  const config = await tracked("packages/app/vitest.config.ts");
  const command = pkg.scripts?.["test:browser"];
  const runner =
    command === "node ./scripts/run-tests.mjs --project browser"
      ? await tracked("packages/app/scripts/run-tests.mjs")
      : "";
  const usesBrowserRunner =
    runner.includes('require.resolve("vitest/package.json")') &&
    runner.includes('[vitestEntry, "run", ...vitestArgs]') &&
    runner.includes('args[1] === "browser"') &&
    !runner.includes("attachmentsDir");
  if (
    (command !== "vitest run --project browser" && !usesBrowserRunner) ||
    !/^\^?4\./.test(pkg.devDependencies?.vitest ?? "") ||
    !/^\^?4\./.test(pkg.devDependencies?.["@vitest/browser-playwright"] ?? "") ||
    !config.includes('from "@vitest/browser-playwright"') ||
    !config.includes('name: "browser"') ||
    !config.includes('screenshotDirectory: ".vitest-screenshots"') ||
    /attachmentsDir\s*:/.test(config)
  )
    throw Error("Vitest attachment producer configuration changed");
  const directory = "packages/app/.vitest-attachments";
  const files = await readdir(path.join(root, directory));
  // Vitest 4 hashes the original resolved source path with SHA-1, not the image bytes.
  if (files.some((name) => !/^[a-f0-9]{40}\.png$/.test(name)))
    throw Error("Unknown Vitest attachment data");
  await generatedDirectory(root, directory, new Set(files.map((name) => `${directory}/${name}`)));
  for (const name of files)
    await generatedFile(root, `${directory}/${name}`, true, (bytes) => {
      if (
        bytes.length < 45 ||
        !bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
        bytes.readUInt32BE(8) !== 13 ||
        bytes.toString("ascii", 12, 16) !== "IHDR" ||
        bytes.readUInt32BE(16) === 0 ||
        bytes.readUInt32BE(20) === 0 ||
        !bytes.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"))
      )
        throw Error("Invalid Vitest PNG attachment");
    });
  return true;
}
async function pythonBytecodeCache(root: string, name: string) {
  const dir = name.slice(0, -1);
  const files = await readdir(path.join(root, dir), { withFileTypes: true });
  if (
    files.length > 4096 ||
    files.some(
      (file) =>
        !file.isFile() ||
        !/^[\w.-]+\.cpython-3(?:[789]|1\d)t?(?:\.opt-[12])?\.pyc$/.test(file.name),
    )
  )
    return false;
  const allowed = new Set(files.map((file) => path.posix.join(dir, file.name)));
  await generatedDirectory(root, dir, allowed);
  for (const file of allowed) {
    await generatedFile(root, file, false, (bytes) => {
      // PEP 552 header, then a marshalled code object. Never load or execute it.
      if (
        bytes.length < 32 ||
        bytes.readUInt16LE(0) < 3390 ||
        bytes.readUInt16LE(0) >= 3800 ||
        bytes.readUInt16LE(2) !== 0x0a0d ||
        ![0, 1, 3].includes(bytes.readUInt32LE(4)) ||
        (bytes.readUInt8(16) & 0x7f) !== 0x63
      )
        throw Error("Unknown Python cache data: " + file);
    });
  }
  return true;
}

async function standardBuildOutput(
  root: string,
  name: string,
  tracked: (name: string) => Promise<string>,
) {
  if (/(^|\/)__pycache__\/$/.test(name)) return pythonBytecodeCache(root, name);
  if (/(^|\/)(?:dist|\.cache)\/$/.test(name))
    return viteOutput(root, name, tracked, (prefix) =>
      git(root, "ls-tree", "-rz", "HEAD", "--", ":(literal)" + prefix),
    );
  if (/(^|\/)target\/$/.test(name))
    return cargoCache(root, name, tracked, (file) => {
      throw Error("Unclassified ignored task data must be reviewed: " + name + file.slice(0, 180));
    });
  if (name === "packages/app/.vitest-attachments/") return vitestAttachments(root, tracked);
  const cache = /^packages\/(cli|desktop)\/tsconfig\.tsbuildinfo$/.exec(name);
  if (cache) return compilerCacheOutput(root, name, cache[1], tracked);
  if (name === "packages/expo-two-way-audio/build/") return expoBuildOutput(root, name, tracked);
  const protocolFiles = {
    "packages/protocol/codegen/generated/":
      "packages/protocol/codegen/generated/ws-outbound.compile.ts",
    "packages/protocol/src/generated/validation/ws-outbound-schema-metadata.ts":
      "packages/protocol/src/generated/validation/ws-outbound-schema-metadata.ts",
    "packages/protocol/src/generated/validation/ws-outbound.aot.ts":
      "packages/protocol/src/generated/validation/ws-outbound.aot.ts",
  };
  const output = protocolFiles[name as keyof typeof protocolFiles];
  if (!output) return false;
  const producer = await tracked("packages/protocol/scripts/generate-validation-aot.mjs"),
    pkg = JSON.parse(await tracked("packages/protocol/package.json"));
  for (const file of Object.values(protocolFiles))
    if (!producer.includes(file.replace("packages/protocol/", "")))
      throw Error("Protocol generator output provenance changed");
  if (
    !["pnpm run generate:validators", "npm run generate:validators"].includes(
      pkg.scripts?.prebuild,
    ) ||
    !pkg.scripts?.["generate:validators"]?.includes("scripts/generate-validation-aot.mjs")
  )
    throw Error("Protocol generator lifecycle changed");
  if (name.endsWith("/")) await generatedDirectory(root, name.slice(0, -1), new Set([output]));
  const prefix = await generatedFile(root, output);
  const header = output.endsWith("ws-outbound.aot.ts")
    ? "// @ts-nocheck\n// AUTO-GENERATED by zod-aot — DO NOT EDIT\n// Source: ws-outbound-schema-metadata.js"
    : "// AUTO-GENERATED by generate-validation-aot.mjs — DO NOT EDIT\n";
  if (!prefix.startsWith(header)) throw Error("Generated protocol header changed: " + output);
  return true;
}
async function validatedManagedReceiptFingerprint(
  root: string,
  validateReceipt?: (root: string) => Promise<string>,
  native = false,
) {
  if (!validateReceipt)
    throw new Error("Trusted managed dependency receipt validator is unavailable");
  if (native) {
    const { sha256, dev, ino } = await readTaskDependencyReceipt(root);
    const proof = await validateReceipt(root);
    if (!/^[a-f0-9]{64}$/.test(proof))
      throw new Error("Managed dependency receipt validator returned invalid proof");
    const after = await readTaskDependencyReceipt(root);
    if (sha256 !== after.sha256 || dev !== after.dev || ino !== after.ino)
      throw new Error("Managed dependency receipt changed during validation");
    return proof;
  }
  const bytes = await generatedFile(root, ".managed-dependencies.json", true);
  const stat = await lstat(path.join(root, ".managed-dependencies.json"));
  if ((stat.mode & 0o777) !== 0o600) throw new Error("Managed dependency receipt must be private");
  const managedDependencyReceiptDigest = await validateReceipt(root);
  if (!/^[a-f0-9]{64}$/.test(managedDependencyReceiptDigest))
    throw new Error("Managed dependency receipt validator returned invalid proof");
  if ((await generatedFile(root, ".managed-dependencies.json", true)) !== bytes)
    throw new Error("Managed dependency receipt changed during validation");
  const after = await lstat(path.join(root, ".managed-dependencies.json"));
  if (after.dev !== stat.dev || after.ino !== stat.ino)
    throw new Error("Managed dependency receipt identity changed during validation");
  return managedDependencyReceiptDigest;
}

async function verifiedFailedScratch(
  root: string,
  preparation: ManagedDependencyPreparation,
  validateScratch?: (root: string) => Promise<void>,
) {
  const scratch = `.lab/dependency-scratch-${preparation.preparationId}`;
  if (await absent(path.join(root, scratch))) return new Set<string>();
  if (!validateScratch) throw Error("Failed dependency scratch validator is unavailable");
  await validateScratch(root);
  return new Set([scratch]);
}

/** A closed failed setup may leave only its exact writer bookkeeping, not arbitrary ignored trees. */
async function issuedPreparationRoots(
  root: string,
  preparation: ManagedDependencyPreparation,
  validateScratch?: (root: string) => Promise<void>,
) {
  const output = await git(
    root,
    "status",
    "--porcelain=v1",
    "--ignored=matching",
    "--untracked-files=normal",
    "-z",
  );
  const roots: string[] = [];
  const fence = `.lab/dependency-writer-fences-v1/${preparation.preparationId}.json`;
  for (const entry of output.split("\0").filter(Boolean)) {
    if (!entry.startsWith("!! ")) throw Error("Task checkout contains unpublished files");
    const name = entry.slice(3);
    if (name === ".lab-config.json") {
      await assertLegacyLabIdentity({ worktreeRoot: root, mainRepoRoot: preparation.sourceRoot });
    } else if (name === ".lab/") {
      const verifiedSubtrees = await verifiedFailedScratch(root, preparation, validateScratch);
      await generatedDirectory(root, ".lab", new Set([fence]), verifiedSubtrees);
      if (!(await absent(path.join(root, fence)))) {
        const value = JSON.parse(await generatedFile(root, fence, true));
        const binding = value.binding;
        const keys = [
          "preparationId",
          "generation",
          "contextDigest",
          "donorDigest",
          "inputsDigest",
          "root",
          "dev",
          "ino",
        ];
        if (
          value.schemaVersion !== 1 ||
          value.kind !== "project-dependency-kernel-writer" ||
          Object.keys(value).sort().join() !== ["binding", "kind", "schemaVersion"].join() ||
          !binding ||
          Object.keys(binding).sort().join() !== keys.sort().join() ||
          binding.preparationId !== preparation.preparationId ||
          binding.generation !== preparation.generation ||
          binding.root !== root ||
          binding.dev !== preparation.rootDev ||
          binding.ino !== preparation.rootIno ||
          ![binding.contextDigest, binding.donorDigest, binding.inputsDigest].every(
            (hashValue) => typeof hashValue === "string" && /^[a-f0-9]{64}$/.test(hashValue),
          )
        )
          throw Error("Failed preparation writer bookkeeping changed");
        if (((await lstat(path.join(root, fence))).mode & 0o777) !== 0o600)
          throw Error("Failed preparation writer bookkeeping must be private");
      }
    } else throw Error(`Failed preparation has unverified output to preserve: ${name}`);
    roots.push(name);
  }
  if (!(await absent(path.join(root, ".managed-dependencies.json"))))
    throw Error("Issued preparation has a dependency receipt; preserve it for exact recovery");
  return { roots: roots.sort(), managedDependencyReceiptDigest: undefined };
}

// Git marks ignored directories with a trailing slash, but reports links without it.
// Only classify the link itself. Never traverse a build cache or dependency target.
async function isBuildLink(root: string, name: string) {
  if (!/(^|\/)(node_modules|target|dist|\.audio-cache)$/.test(name)) return false;
  const file = path.join(root, name);
  return (
    (await realpath(path.dirname(file))) === path.dirname(file) &&
    (await lstat(file)).isSymbolicLink()
  );
}

// Per-clone choice. Never load removal rules from the task's tracked files or global config.
export async function declaredTaskOutput(root: string, name: string, configured: string) {
  if (
    !name.endsWith("/") ||
    !configured.split("\0").includes(name.slice(0, -1)) ||
    !/^(?:[\w.-]+\/)+$/.test(name)
  )
    return false;
  const blocked =
    /^(?:\.{1,2}|\.git|\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|credentials(?:\..*)?|.*\.(?:db|sqlite3?|pem|key|p12|kdbx)(?:-wal|-shm)?)$/i;
  if (
    name
      .slice(0, -1)
      .split("/")
      .some((part) => blocked.test(part))
  )
    return false;
  const base = path.join(root, name.slice(0, -1));
  const owner = await lstat(root);
  if ((await realpath(base)) !== base || !(await lstat(base)).isDirectory()) return false;
  const pending = [base];
  let count = 0;
  while (pending.length) {
    const file = pending.pop()!;
    const info = await lstat(file);
    if (
      ++count > 100000 ||
      info.dev !== owner.dev ||
      info.uid !== owner.uid ||
      info.mode & 0o022 ||
      blocked.test(path.basename(file))
    )
      return false;
    if (info.isDirectory()) {
      for (const child of await readdir(file)) pending.push(path.join(file, child));
    } else if (!info.isFile() || info.nlink !== 1) return false;
  }
  return true;
}
async function requireRetainedConfig(root: string) {
  const proof = await retainedTaskConfig(root);
  if (!proof) throw new Error("Unpublished paseo.json differs from verified local main history");
  return proof.blob;
}

function knownTaskRoot(name: string, nekoProject: boolean) {
  const dependency = /(^|\/)node_modules\/$/.test(name);
  const build = nekoProject && /^packages\/[^/]+\/dist\/$/.test(name);
  const lab =
    name === ".lab-config.json" ||
    (nekoProject &&
      [
        ".lab/",
        "packages/app/.expo/",
        "packages/app/.vitest-screenshots/",
        "packages/desktop/electron-builder.local.cjs",
        "packages/desktop/electron-builder.developer-id.cjs",
      ].includes(name));
  return dependency || build || lab;
}

async function approvedInventory(
  root: string,
  completion: WorkspaceTaskCompletion | undefined,
  blockedPaths: string[],
) {
  if (
    !completion?.outputReview ||
    completion.state === "invalidated" ||
    completion.state === "retired" ||
    completion.task.root !== root ||
    (await outputSnapshot(root, completion.task.id, blockedPaths)).snapshot !==
      completion.outputReview.snapshot
  )
    return false;
  return true;
}

async function ownedArtifacts(root: string, workspaceId: string, entry: string) {
  if (entry !== "!! .paseo-task-artifacts/" && entry !== "?? .paseo-task-artifacts/") return false;
  const directory = await inspectTaskArtifacts({ cwd: root, workspaceId });
  if (!directory || (await readdir(path.dirname(directory))).length !== 1)
    throw Error("Task artifacts have missing or mixed ownership");
  return true;
}

function isManagedReceipt(entry: string) {
  return (
    entry.slice(3) === ".managed-dependencies.json" &&
    (entry.startsWith("?? ") || entry.startsWith("!! "))
  );
}
async function isDisposableNodeCache(root: string, entry: string) {
  return (
    (entry === "?? node-compile-cache/" || entry === "!! node-compile-cache/") &&
    verifiedNodeCache(root).catch(() => false)
  );
}
async function isGeneratedSourceMap(root: string, name: string) {
  const map = JSON.parse(await generatedFile(root, name, true));
  return (
    map?.version === 3 &&
    typeof map.mappings === "string" &&
    map.mappings.length > 0 &&
    Array.isArray(map.sources) &&
    map.sources.length > 0 &&
    map.sources.every((v: unknown) => typeof v === "string") &&
    Array.isArray(map.names) &&
    Array.isArray(map.sourcesContent) &&
    map.sources.length === map.sourcesContent.length
  );
}

// Older runners exported the checkout as TMPDIR. These signatures admit
// generated files to snapshot review only, never to automatic deletion.
async function legacyBuildCandidate(root: string, name: string) {
  const regular = async (file: string) => {
    const stat = await lstat(path.join(root, file));
    if (!stat.isFile() || stat.nlink !== 1) throw Error("Not a generated file");
    return stat.size;
  };
  if (/^esbuild-[a-f0-9]{64}\.map$/.test(name)) {
    await regular(name);
    return isGeneratedSourceMap(root, name);
  }
  if (!/^[\w-]{16,64}\/$/.test(name)) return false;
  const base = path.join(root, name.slice(0, -1)),
    ssr = path.join(base, "ssr");
  if (
    (await realpath(base)) !== base ||
    (await readdir(base)).join() !== "ssr" ||
    (await realpath(ssr)) !== ssr
  )
    return false;
  const entries = await readdir(ssr);
  if (!entries.length || entries.length > 512) return false;
  let bytes = 0;
  for (const key of entries) {
    const file = name + "ssr/" + key;
    if (
      !/^[a-f0-9]{40}$/.test(key) ||
      (bytes += await regular(file)) > 32 * 1024 * 1024 ||
      !(await generatedFile(root, file)).includes("__vite_ssr_")
    )
      return false;
  }
  return true;
}

class UnpublishedTaskDataError extends Error {
  constructor(readonly paths: string[]) {
    super("Task checkout contains unpublished files");
  }
}

async function reviewableUntracked(root: string, entry: string) {
  if (!entry.startsWith("?? ")) throw new Error("Task checkout contains unpublished files");
  const relative = entry.slice(3);
  if (await legacyBuildCandidate(root, relative).catch(() => false)) return relative;
  throw new UnpublishedTaskDataError([relative]);
}

async function disposableRoots(
  root: string,
  workspaceId: string,
  validateReceipt?: (root: string) => Promise<string>,
  preparation?: ManagedDependencyPreparation,
  validateScratch?: (root: string) => Promise<void>,
  completion?: WorkspaceTaskCompletion,
  nekoProject = true,
) {
  if (preparation?.state === "issued")
    return {
      ...(await issuedPreparationRoots(root, preparation, validateScratch)),
      retainedConfigBlob: undefined,
    };
  let retainedConfigBlob: string | undefined;
  const native = Boolean(preparation);
  let managedDependencyReceiptDigest: string | undefined;
  const output = await git(
    root,
    "status",
    "--porcelain=v1",
    "--ignored=matching",
    "--untracked-files=normal",
    "-z",
  );
  const roots: string[] = [],
    blockedPaths: string[] = [],
    blockers: string[] = [];
  let configured: string | undefined;
  const declared = async (name: string) => {
    if (!name.endsWith("/")) return false;
    configured ??= await git(
      root,
      "config",
      "--local",
      "--no-includes",
      "--null",
      "--get-all",
      "neko.disposableOutput",
    ).catch(() => "");
    return declaredTaskOutput(root, name, configured);
  };
  const inputs = new Map<string, Promise<string>>();
  const tracked = (name: string) => {
    let value = inputs.get(name);
    if (!value) {
      value = git(root, "show", `HEAD:${name}`);
      inputs.set(name, value);
    }
    return value;
  };
  for (const entry of output.split("\0").filter(Boolean)) {
    if (isManagedReceipt(entry)) {
      managedDependencyReceiptDigest = await validatedManagedReceiptFingerprint(
        root,
        validateReceipt,
        native,
      );
      roots.push(".managed-dependencies.json");
      continue;
    }
    if (await ownedArtifacts(root, workspaceId, entry)) {
      roots.push(".paseo-task-artifacts/");
      continue;
    }
    if (entry === "?? paseo.json") {
      retainedConfigBlob = await requireRetainedConfig(root);
      roots.push("paseo.json");
      continue;
    }
    if (await isDisposableNodeCache(root, entry)) {
      roots.push(entry.slice(3));
      continue;
    }
    if (!entry.startsWith("!! ")) {
      const relative = await reviewableUntracked(root, entry);
      blockedPaths.push(relative);
      blockers.push("Legacy build output requires review: " + relative);
      continue;
    }
    const name = entry.slice(3);
    try {
      if (
        !knownTaskRoot(name, nekoProject) &&
        !(await isBuildLink(root, name)) &&
        !(await declared(name)) &&
        !(await standardBuildOutput(root, name, tracked))
      )
        throw Error(`Unclassified ignored task data must be reviewed: ${name}`);
      roots.push(name);
    } catch (error) {
      blockedPaths.push(name);
      blockers.push(
        error instanceof Error ? error.message : "Ignored task data unavailable: " + name,
      );
    }
  }
  if (
    !(await absent(path.join(root, ".managed-dependencies.json"))) &&
    !managedDependencyReceiptDigest
  )
    throw new Error("Managed dependency receipt must be untracked validated bookkeeping");
  if (blockers.length) {
    if (!(await approvedInventory(root, completion, blockedPaths)))
      throw new IgnoredTaskDataError(blockers, blockedPaths);
    roots.push(...blockedPaths);
  }
  return { roots: roots.sort(), managedDependencyReceiptDigest, retainedConfigBlob };
}

// Git archive checks know nothing about reviewed outputs. Isolate only the
// validated, untracked cache roots, leaving the ordinary Git check enabled.
async function archiveWithoutCaches(task: WorkspaceTaskFinalization, archive: () => Promise<void>) {
  const paths: string[] = [];
  for (const name of task.disposableRoots) {
    if (
      name === "node-compile-cache/" ||
      /^esbuild-[a-f0-9]{64}\.map$/.test(name) ||
      /^[\w-]{16,64}\/$/.test(name)
    ) {
      if (
        (await isDisposableNodeCache(task.root, "?? " + name)) ||
        (await legacyBuildCandidate(task.root, name).catch(() => false))
      )
        paths.push(name.replace(/\/$/, ""));
    }
  }
  if (!paths.length) return archive();
  const pending = await mkdtemp(path.join(path.dirname(task.root), ".neko-reviewed-cache-"));
  const moved: string[] = [];
  try {
    for (const name of paths) {
      const original = path.join(task.root, name);
      const target = path.join(pending, name);
      const before = await lstat(original);
      await rename(original, target);
      moved.push(name);
      const after = await lstat(target);
      if (before.ino !== after.ino || before.dev !== after.dev || before.mtimeMs !== after.mtimeMs)
        throw Error("Task cache changed during archive");
    }
    await archive();
    if (!(await absent(task.root))) throw Error("Task checkout retained");
  } catch (error) {
    for (const name of moved.toReversed()) {
      const dest = path.join(task.root, name);
      const root = await lstat(task.root).catch(() => null);
      if (
        !root ||
        root.dev !== task.rootDevice ||
        root.ino !== task.rootInode ||
        !(await absent(dest))
      )
        throw Error("Task cache retained for recovery at " + pending, { cause: error });
      await rename(path.join(pending, name), dest);
    }
    await rmdir(pending);
    throw error;
  }
  for (const name of moved) await rm(path.join(pending, name), { recursive: true });
  await rmdir(pending);
}

function sameCompletionScope(
  current: WorkspaceTaskFinalization,
  frozen: WorkspaceTaskFinalization,
) {
  const scope = (task: WorkspaceTaskFinalization) => ({
    root: task.root,
    rootDevice: task.rootDevice,
    rootInode: task.rootInode,
    branch: task.branch,
    headSha: task.headSha,
    evidenceId: task.evidenceId,
    repository: task.repository,
    sourceWorkspaceId: task.sourceWorkspaceId,
    ownershipRevision: task.ownershipRevision,
    lead: task.lead,
    disposableRoots: task.disposableRoots,
    managedDependencyReceiptDigest: task.managedDependencyReceiptDigest,
    retainedConfigBlob: task.retainedConfigBlob,
  });
  return digest(scope(current)) === digest(scope(frozen));
}

type EligibleTask = PersistedWorkspaceRecord & {
  worktreeRoot: string;
  mainRepoRoot: string;
  branch: string;
  parentWorkspaceId: string;
};
function assertEligible(
  record: PersistedWorkspaceRecord,
  serverId: string,
): asserts record is EligibleTask {
  if (
    !record.isPaseoOwnedWorktree ||
    record.kind !== "worktree" ||
    (record.creatorAgent && record.creatorAgent.serverId !== serverId) ||
    !record.parentWorkspaceId ||
    !record.worktreeRoot ||
    !record.mainRepoRoot ||
    !record.branch ||
    record.branch === "main" ||
    record.background ||
    record.untrustedSource ||
    (record.workspacePurpose && record.workspacePurpose !== "task")
  )
    throw new Error("Only verified agent-created self-development tasks can be finalized");
}
async function ownedTaskDirectory(record: EligibleTask) {
  await assertWorkspaceTaskStorage(record);
  const stat = await lstat(record.worktreeRoot);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (await realpath(record.worktreeRoot)) !== record.worktreeRoot ||
    stat.uid !== process.getuid?.()
  )
    throw new Error("Task checkout owner or identity changed");
  return stat;
}

async function assertNativeTaskIdentity(
  record: EligibleTask,
  stat: Awaited<ReturnType<typeof ownedTaskDirectory>>,
  validateReceipt?: TaskFinalizationDependencies["validateManagedDependencyReceipt"],
) {
  const preparation = record.managedDependencyPreparation;
  if (preparation) {
    if (preparation.writerState !== "closed")
      throw new Error(
        "Dependency preparation writer closure is unconfirmed; task cleanup remains blocked",
      );
    if (
      preparation.workspaceId !== record.workspaceId ||
      preparation.root !== record.worktreeRoot ||
      preparation.rootDev !== stat.dev ||
      preparation.rootIno !== stat.ino ||
      preparation.sourceRoot !== record.mainRepoRoot ||
      preparation.branch !== record.branch
    )
      throw new Error("Server-issued task dependency preparation changed or is incomplete");
    if (preparation.state === "issued") {
      if (
        preparation.receipt ||
        preparation.serverId !== record.creatorAgent?.serverId ||
        (preparation.projectId !== undefined && preparation.projectId !== record.projectId) ||
        preparation.repository !== (await repository(record))
      )
        throw Error("Failed preparation task ownership changed");
      return;
    }
    // The host validator binds the receipt to this server, repository and registered source.
    // Native project preparation does not create legacy lab metadata.
    if (!validateReceipt || !/^[a-f0-9]{64}$/.test(await validateReceipt(record.worktreeRoot)))
      throw new Error("Trusted managed dependency receipt proof is unavailable");
    return;
  }
}

async function assertLegacyLabIdentity(
  record: Pick<EligibleTask, "worktreeRoot" | "mainRepoRoot">,
) {
  const manifestPath = path.join(record.worktreeRoot, ".lab-config.json");
  const manifestInfo = await lstat(manifestPath);
  if (
    !manifestInfo.isFile() ||
    manifestInfo.isSymbolicLink() ||
    manifestInfo.nlink !== 1 ||
    manifestInfo.size > 8192 ||
    manifestInfo.uid !== process.getuid?.()
  )
    throw new Error("Self-development task manifest changed");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (
    manifest.role !== "development-lab" ||
    manifest.root !== record.worktreeRoot ||
    manifest.projectSource !== record.mainRepoRoot
  )
    throw new Error("Task has no exact self-development lab authority");
}

async function labIdentity(
  record: EligibleTask,
  validateReceipt?: TaskFinalizationDependencies["validateManagedDependencyReceipt"],
) {
  const writer = record.managedDependencyPreparation?.writerState;
  if (writer && writer !== "closed")
    throw new Error(
      "Dependency preparation writer closure is unconfirmed; task cleanup remains blocked",
    );
  const stat = await ownedTaskDirectory(record);
  if (record.managedDependencyPreparation) {
    await assertNativeTaskIdentity(record, stat, validateReceipt);
  } else if (!(await absent(path.join(record.worktreeRoot, ".lab-config.json")))) {
    // If legacy evidence is present, do not ignore malformed or substituted evidence.
    await assertLegacyLabIdentity(record);
  } else if (record.workspacePurpose !== "task" || !record.creatorAgent) {
    throw new Error("Task has no registered creator proof or legacy lab manifest");
  }
  // A host-registered task can complete without a dependency run or generated
  // legacy lab config. Finalization still rechecks Lead ownership, Git identity,
  // the reviewed change, idle state, and retained data before writing anything.
  return stat;
}

function assertRetryScope(
  record: EligibleTask,
  previous: WorkspaceTaskFinalization,
  ownership: TaskOwnership,
) {
  const evidence = record.developmentEvidence;
  const current = {
    root: record.worktreeRoot,
    branch: record.branch,
    headSha: evidence?.headSha,
    sourceWorkspaceId: evidence?.sourceWorkspaceId,
    repository: evidence?.repository,
    evidenceId: evidence?.id,
    lead: ownership.lead,
  };
  const frozen = {
    root: previous.root,
    branch: previous.branch,
    headSha: previous.headSha,
    sourceWorkspaceId: previous.sourceWorkspaceId,
    repository: previous.repository,
    evidenceId: previous.evidenceId,
    lead: previous.lead,
  };
  if (digest(current) !== digest(frozen))
    throw new Error("Original task scope changed; retry cannot adopt a different task");
}

export async function recoverTaskCompletion(
  record: PersistedWorkspaceRecord,
  registry: WorkspaceRegistry,
  gate: WorkspaceTaskFinalizationGate,
  cancellations?: { has(id: string): Promise<boolean> },
) {
  const review = record.taskCompletionReview;
  if (review?.state === "review-needed") {
    if (!cancellations || (await cancellations.has(review.id))) {
      await registry.update(record.workspaceId, (r) => ({
        ...r,
        taskCompletionReview: {
          ...review,
          state: "suppressed",
          blocker: "New work or unavailable durable cancellation storage; review the task again",
        },
      }));
    } else gate.bindCompletion(record.workspaceId, review.id);
  }
  const intent = record.taskCompletion;
  if (!intent || intent.state === "invalidated" || intent.state === "retired") return;
  if (!cancellations) {
    await registry.update(record.workspaceId, (r) => ({
      ...r,
      taskCompletion: {
        ...intent,
        state: "invalidated",
        reason: "Durable cancellation storage unavailable; declaration canceled",
      },
    }));
    return;
  }
  gate.bindCompletion(record.workspaceId, intent.task.id);
  if (await cancellations.has(intent.task.id)) {
    await registry.update(record.workspaceId, (r) => ({
      ...r,
      taskCompletion: {
        ...intent,
        state: "invalidated",
        reason: "New work durably canceled completion",
      },
    }));
  }
}

/** Explicit completion of one reviewed self-development task. Never called by turn-finished. */
// An unchanged blocker can defer work, never authorize retirement. Reinspect
// periodically even if a nested edit did not change the directory timestamp.
async function blockerStamp(root: string, paths: string[]) {
  if (!paths.length || paths.length > 64) return;
  const config = await git(root, "rev-parse", "--path-format=absolute", "--git-path", "config");
  const stamps = [];
  for (const file of [config, ...paths.map((name) => path.join(root, name.replace(/\/$/, "")))]) {
    const stat = await lstat(file);
    stamps.push([stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size]);
  }
  return JSON.stringify(stamps);
}

export class WorkspaceTaskFinalizer {
  private readonly consumerProbes = new Map<string, number>();
  private readonly waitingOutputs = new Map<
    string,
    { id: string; paths: string[]; stamp: string; until: number; probe: number }
  >();

  private async unchangedOutput(workspaceId: string, intent: WorkspaceTaskCompletion, now: number) {
    const wait = this.waitingOutputs.get(workspaceId);
    if (!wait || wait.id !== intent.task.id || wait.until <= now) return false;
    if (now < wait.probe) return true;
    wait.probe = now + 60_000;
    return wait.stamp === (await blockerStamp(intent.task.root, wait.paths).catch(() => undefined));
  }

  private readonly previews = new Map<string, Preview>();
  constructor(private readonly deps: TaskFinalizationDependencies) {}

  async status(workspaceId: string) {
    const record = await this.record(workspaceId);
    return record.taskFinalization ?? null;
  }

  private async record(id: string) {
    const record = await this.deps.registry.get(id);
    if (!record) throw new Error("Task workspace unavailable");
    return record;
  }

  private async releaseRevision(source: PersistedWorkspaceRecord): Promise<string | null> {
    const releaseRoot = this.deps.releaseRepository;
    if (releaseRoot && source.cwd !== releaseRoot) {
      // Match aliases of the managed checkout and other clones of the release producer.
      const canonical = (await absent(releaseRoot)) ? null : await realpath(releaseRoot);
      if (
        source.cwd !== canonical &&
        !(await git(
          source.cwd,
          "ls-tree",
          "--name-only",
          await taskIntegrationRef(source.cwd),
          "--",
          "scripts/prepare-managed-local-release.mjs",
        ))
      ) {
        return null;
      }
    }
    const applied = await this.deps.appliedRevision();
    if (!applied) throw new Error("Applied release authority unavailable");
    return applied;
  }

  // Existing sidebar clients require a concrete SHA on every retirement receipt.
  // For standalone work the destination is local main, pinned again before removal.
  private async integrationRevision(source: PersistedWorkspaceRecord) {
    return (
      (await this.releaseRevision(source)) ??
      (await git(
        source.cwd,
        "rev-parse",
        "--verify",
        (await taskIntegrationRef(source.cwd)) + "^{commit}",
      ))
    );
  }

  private async source(task: WorkspaceTaskFinalization) {
    const source = await this.record(task.sourceWorkspaceId);
    if (source.archivedAt || (await repository(source)) !== task.repository)
      throw new Error("Retained source identity changed");
    const integration = await taskIntegrationRef(source.cwd);
    if (
      integration === "refs/heads/" + task.branch ||
      (await git(source.cwd, "symbolic-ref", "HEAD")) !== integration
    )
      throw new Error("Retained source must be on the local integration branch " + integration);
    const release = await this.releaseRevision(source);
    const localTip = await git(source.cwd, "rev-parse", "--verify", integration + "^{commit}");
    await taskIntegration(source.cwd, task.headSha, localTip, release === null);
    const applied = release ?? localTip;
    if (applied !== task.appliedRevision) throw new Error("Applied release changed; inspect again");
    if (release !== null)
      await git(source.cwd, "merge-base", "--is-ancestor", task.headSha, applied);
    return source;
  }

  private isNekoProject(record: PersistedWorkspaceRecord) {
    return !this.deps.releaseRepository || record.mainRepoRoot === this.deps.releaseRepository;
  }

  private async unchanged(task: WorkspaceTaskFinalization, removed: boolean) {
    const record = await this.record(task.workspaceId);
    const owner = await this.deps.owner(record);
    if (
      digest(owner.lead) !== digest(task.lead) ||
      owner.revision !== task.ownershipRevision ||
      record.developmentEvidence?.id !== task.evidenceId
    )
      throw new Error("Task owner or review evidence changed");
    const source = await this.source(task);
    const worktrees = await git(source.cwd, "worktree", "list", "--porcelain");
    if (removed) {
      if (!(await absent(task.root)) || worktrees.split("\n").includes(`worktree ${task.root}`))
        throw new Error("Task directory or Git worktree registration remains");
    } else {
      const info = await lstat(task.root);
      if (
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        (await realpath(task.root)) !== task.root ||
        info.dev !== task.rootDevice ||
        info.ino !== task.rootInode
      )
        throw new Error("Task checkout identity changed");
      const gitFile = await lstat(path.join(task.root, ".git"));
      if (
        !gitFile.isFile() ||
        gitFile.isSymbolicLink() ||
        (await repository(record)) !== task.repository
      )
        throw new Error("Task Git ownership changed");
      if (
        !worktrees.split("\n").includes(`worktree ${task.root}`) ||
        (await git(task.root, "branch", "--show-current")) !== task.branch ||
        (await git(task.root, "rev-parse", "HEAD")) !== task.headSha
      )
        throw new Error("Task branch or tip changed");
      assertEligible(record, this.deps.serverId);
      await labIdentity(record, this.deps.validateManagedDependencyReceipt);
      const disposable = await disposableRoots(
        task.root,
        record.workspaceId,
        this.deps.validateManagedDependencyReceipt,
        record.managedDependencyPreparation,
        this.deps.validateFailedDependencyScratch,
        record.taskCompletion,
        this.isNekoProject(record),
      );
      if (
        digest(disposable) !==
        digest({
          roots: task.disposableRoots,
          managedDependencyReceiptDigest: task.managedDependencyReceiptDigest,
          retainedConfigBlob: task.retainedConfigBlob,
        })
      )
        throw new Error("Task disposable output scope changed; inspect again");
    }
    return source;
  }

  async inspect(
    principal: object,
    workspaceId: string,
    declaring = false,
  ): Promise<WorkspaceTaskFinalizationPreview> {
    const record = await this.record(workspaceId);
    const result: WorkspaceTaskFinalizationPreview = {
      workspaceId,
      name: record.title || record.displayName,
      blockers: [],
    };
    try {
      if (record.taskFinalization?.phase === "retired")
        return { ...result, task: record.taskFinalization, blockers: ["Task is already retired"] };
      assertEligible(record, this.deps.serverId);
      await this.assertNotRetained(record);
      const evidence = record.developmentEvidence;
      if (!evidence) throw new Error("Capture the exact reviewed task tip before finalizing");
      const sourceRecord = await this.record(evidence.sourceWorkspaceId);
      if (sourceRecord.cwd !== record.mainRepoRoot)
        throw new Error("Task retained source is not its registered main checkout");
      const ownership = await this.deps.owner(record);
      const agents = await this.deps.agents(workspaceId);
      assertTaskSessionEvidence(agents, ownership);
      this.deps.gate.watch(workspaceId, agents.ids);
      this.deps.gate.assertSettled(workspaceId);
      if (!declaring) await this.deps.assertIdle(record, agents.ids);
      const previous = record.taskFinalization;
      const missing = await absent(record.worktreeRoot);
      let task: WorkspaceTaskFinalization;
      if (missing) {
        if (
          !previous ||
          !["archiving", "branch-pending", "blocked"].includes(previous.phase) ||
          !record.archivedAt
        )
          throw new Error("Missing task checkout has no recoverable finalization receipt");
        assertRetryScope(record, previous, ownership);
        task = {
          ...previous,
          phase: "pending",
          updatedAt: new Date().toISOString(),
          appliedRevision: declaring ? "" : await this.integrationRevision(sourceRecord),
          ownershipRevision: ownership.revision,
          ownershipProof: ownership.proof,
        };
      } else {
        if (record.archivedAt)
          throw new Error("Task is archived; inspect the pending finalization before restoring");
        const stat = await labIdentity(record, this.deps.validateManagedDependencyReceipt);
        const disposable = await disposableRoots(
          record.worktreeRoot,
          record.workspaceId,
          this.deps.validateManagedDependencyReceipt,
          record.managedDependencyPreparation,
          this.deps.validateFailedDependencyScratch,
          record.taskCompletion,
          this.isNekoProject(record),
        );
        task = {
          id: randomUUID(),
          phase: "pending",
          workspaceId,
          serverId: this.deps.serverId,
          root: record.worktreeRoot,
          rootDevice: stat.dev,
          rootInode: stat.ino,
          branch: record.branch,
          headSha: evidence.headSha,
          sourceWorkspaceId: evidence.sourceWorkspaceId,
          repository: evidence.repository,
          evidenceId: evidence.id,
          appliedRevision: declaring ? "" : await this.integrationRevision(sourceRecord),
          ownershipProof: ownership.proof,
          ownershipRevision: ownership.revision,
          disposableRoots: disposable.roots,
          managedDependencyReceiptDigest: disposable.managedDependencyReceiptDigest,
          retainedConfigBlob: disposable.retainedConfigBlob,
          lead: ownership.lead,
          approvedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      }
      if (declaring) await this.validateDeclaration(task, record, missing);
      else await this.unchanged(task, missing);
      const token = randomUUID(),
        expires = Date.now() + 5 * 60_000;
      this.prunePreviews();
      this.previews.set(token, {
        principal,
        expires,
        task,
        agents,
        recordRevision: revision(record),
        activity: this.deps.gate.revision(workspaceId),
      });
      return { ...result, task, previewToken: token, expiresAt: new Date(expires).toISOString() };
    } catch (error) {
      return {
        ...result,
        task: record.taskFinalization,
        blockers:
          error instanceof IgnoredTaskDataError
            ? error.blockers
            : [error instanceof Error ? error.message : "Task finalization unavailable"],
      };
    }
  }

  private prunePreviews() {
    for (const [id, value] of this.previews)
      if (value.expires < Date.now()) this.previews.delete(id);
    if (this.previews.size >= 32) throw new Error("Too many task finalization previews");
  }

  private async assertNotRetained(record: PersistedWorkspaceRecord) {
    const workspaceId = record.workspaceId;
    const all = await this.deps.registry.listAll();
    if (
      all.some(
        (r) =>
          r.workspaceId !== workspaceId &&
          (r.parentWorkspaceId === workspaceId ||
            r.developmentSourceIds?.includes(workspaceId) ||
            (!r.archivedAt && r.worktreeRoot === record.worktreeRoot)),
      )
    )
      throw new Error("Task is a retained source, shared checkout or owns child workspaces");
  }

  private async validateDeclaration(
    task: WorkspaceTaskFinalization,
    record: PersistedWorkspaceRecord,
    missing: boolean,
  ) {
    if (missing || record.archivedAt)
      throw new Error("Completion requires a live reviewed checkout");
    const stat = await lstat(task.root);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.dev !== task.rootDevice ||
      stat.ino !== task.rootInode
    )
      throw new Error("Task checkout identity changed during acceptance");
    if (
      (await git(task.root, "rev-parse", "HEAD")) !== task.headSha ||
      (await git(task.root, "branch", "--show-current")) !== task.branch ||
      (await repository(record)) !== task.repository
    )
      throw new Error("Reviewed task scope changed");
  }

  // Durable completion belongs to the task. Re-resolve its live hierarchy for
  // each retry, while one-shot deletion previews still pin the entire chain.
  private async currentOwner(record: PersistedWorkspaceRecord, intent: WorkspaceTaskCompletion) {
    const owner = await this.deps.owner(record);
    const previous = intent.task.lead;
    if (
      owner.lead.serverId !== previous.serverId ||
      owner.lead.roomWorkspaceId !== previous.roomWorkspaceId
    )
      throw Error("Task moved outside its accepted lead room");
    if (owner.revision === intent.task.ownershipRevision) return intent;
    return {
      ...intent,
      task: { ...intent.task, lead: owner.lead, ownershipRevision: owner.revision },
    };
  }

  private async repeatAcceptance(
    record: EligibleTask,
    existing: WorkspaceTaskCompletion,
    headSha: string,
    review: import("@getpaseo/protocol/messages").WorkspaceTaskAcceptanceReview,
  ) {
    existing = await this.currentOwner(record, existing);
    const frozen = existing.task;
    const ownership = await this.deps.owner(record);
    assertRetryScope(record, frozen, ownership);
    if (
      frozen.headSha !== headSha ||
      (review.sourceWorkspaceId && frozen.sourceWorkspaceId !== review.sourceWorkspaceId) ||
      (review.evidenceId && frozen.evidenceId !== review.evidenceId) ||
      (review.reviewedBaseSha !== undefined &&
        record.developmentEvidence?.baseSha !== review.reviewedBaseSha) ||
      record.developmentEvidence?.id !== frozen.evidenceId ||
      ownership.revision !== frozen.ownershipRevision ||
      (await this.completionScopeChanged(record, existing))
    )
      throw new Error("Existing completion scope changed");
    const source = await this.record(frozen.sourceWorkspaceId);
    if (
      source.archivedAt ||
      source.cwd !== record.mainRepoRoot ||
      (await repository(source)) !== frozen.repository
    )
      throw new Error("Retained source identity changed");
    return existing;
  }

  private async reviewedSource(
    record: PersistedWorkspaceRecord,
    evidence: NonNullable<PersistedWorkspaceRecord["developmentEvidence"]>,
  ) {
    const source = await this.record(evidence.sourceWorkspaceId);
    if (
      source.archivedAt ||
      source.cwd !== record.mainRepoRoot ||
      (await repository(source)) !== evidence.repository ||
      (await repository(record)) !== evidence.repository
    )
      throw new Error("Reviewed source identity changed");
    return source;
  }

  private async reviewOutputs(
    record: EligibleTask,
    intent: WorkspaceTaskCompletion,
    decision?: WorkspaceTaskCompletion["outputReview"],
  ) {
    if (record.archivedAt || intent.state === "retired") return intent;
    await this.validateDeclaration(intent.task, record, false);
    try {
      await disposableRoots(
        intent.task.root,
        record.workspaceId,
        this.deps.validateManagedDependencyReceipt,
        record.managedDependencyPreparation,
        this.deps.validateFailedDependencyScratch,
        decision ? undefined : intent,
        this.isNekoProject(record),
      );
      return intent;
    } catch (error) {
      if (!(error instanceof IgnoredTaskDataError)) throw error;
      const inventory = await outputSnapshot(intent.task.root, intent.task.id, error.paths);
      if (!decision) return { ...intent, reviewRequired: inventory };
      if (inventory.snapshot !== decision.snapshot || !decision.evidence.trim())
        throw Error("Ignored output changed; inspect again", { cause: error });
      if (await this.completionScopeChanged(record, intent))
        throw Error("Task changed during output review", { cause: error });
      const saved = await this.deps.registry.update(record.workspaceId, (r) => {
        if (
          !r.taskCompletion ||
          r.archivedAt ||
          !reviewRevision(r.taskCompletion) ||
          reviewRevision(r.taskCompletion) !== reviewRevision(record.taskCompletion) ||
          !matchesCompletionScope(r, intent.scopeRevision)
        )
          throw Error("Completion changed during output review", { cause: error });
        return {
          ...r,
          taskCompletion: {
            ...r.taskCompletion,
            // A newly reviewed inventory starts a fresh retry cycle.
            attempts:
              r.taskCompletion.outputReview?.snapshot === decision.snapshot
                ? r.taskCompletion.attempts
                : 0,
            inventoryPending: true,
            outputReview: decision,
            nextAttemptAt: new Date().toISOString(),
          },
        };
      });
      this.waitingOutputs.delete(record.workspaceId);
      return saved!.taskCompletion!;
    }
  }

  private acceptedInventory(
    record: EligibleTask,
    intent: WorkspaceTaskCompletion,
    review: import("@getpaseo/protocol/messages").WorkspaceTaskAcceptanceReview,
  ) {
    return review.reviewOutputs ? this.agentReview(record, intent, review.outputReview) : intent;
  }

  private async agentReview(
    record: EligibleTask,
    intent: WorkspaceTaskCompletion,
    decision?: WorkspaceTaskCompletion["outputReview"],
  ) {
    if (decision) return this.reviewOutputs(record, intent, decision);
    // Acceptance is already committed. A later inventory error must not be
    // reported as a failed declaration.
    try {
      return await this.reviewOutputs(record, intent);
    } catch (error) {
      return {
        ...intent,
        inventoryBlocker: error instanceof Error ? error.message : "Inventory unavailable",
      };
    }
  }

  async inspectAcceptedOutputs(workspaceId: string, headSha: string) {
    return this.deps.exclusive(workspaceId, async () => {
      const record = await this.record(workspaceId);
      assertEligible(record, this.deps.serverId);
      const existing = record.taskCompletion;
      if (
        !existing ||
        existing.state === "invalidated" ||
        existing.state === "retired" ||
        record.archivedAt
      )
        throw Error("No active accepted task at this tip");
      const intent = await this.repeatAcceptance(record, existing, headSha, {});
      const result = await this.agentReview(record, intent);
      if ("inventoryBlocker" in result) return { inventoryBlocker: result.inventoryBlocker };
      if ("reviewRequired" in result) return { reviewRequired: result.reviewRequired };
      return { readyForRetry: true };
    });
  }

  async retryAcceptedCleanup(
    workspaceId: string,
    headSha: string,
    decision?: WorkspaceTaskCompletion["outputReview"],
  ) {
    const retry = await this.deps.exclusive(workspaceId, async () => {
      this.deps.gate.assertCompletionSupport?.();
      const record = await this.record(workspaceId);
      assertEligible(record, this.deps.serverId);
      const existing = record.taskCompletion;
      if (
        !existing ||
        existing.state === "invalidated" ||
        existing.state === "retired" ||
        record.archivedAt
      )
        throw Error("No active accepted task at this tip");
      const intent = await this.repeatAcceptance(record, existing, headSha, {});
      const checked = await this.reviewOutputs(record, intent, decision);
      if ("reviewRequired" in checked)
        throw Error(
          "Inspect ignored outputs and submit the exact reviewed snapshot before retrying",
        );
      return { record: await this.record(workspaceId), intent: checked };
    });
    this.waitingOutputs.delete(workspaceId);
    await this.reconcileCompletion(retry.record, retry.intent, Date.now());
    return (await this.record(workspaceId)).taskCompletion!;
  }

  async declareComplete(
    workspaceId: string,
    headSha: string,
    review: import("@getpaseo/protocol/messages").WorkspaceTaskAcceptanceReview = {},
  ) {
    this.deps.gate.assertCompletionSupport?.();
    return this.deps.exclusive(workspaceId, async () => {
      const record = await this.record(workspaceId);
      assertEligible(record, this.deps.serverId);
      const ownership = await this.deps.owner(record);
      const existing = record.taskCompletion;
      if (existing && existing.state !== "invalidated") {
        const accepted = await this.repeatAcceptance(record, existing, headSha, review);
        return this.acceptedInventory(record, accepted, review);
      }
      if (review.outputReview)
        throw Error("Declare the exact task before reviewing ignored outputs");
      await this.assertNotRetained(record);
      const activity = this.deps.gate.revision(workspaceId);
      const parent = await this.record(ownership.lead.roomWorkspaceId);
      if (review.reviewedBaseSha !== undefined && !review.sourceWorkspaceId)
        throw new Error("A reviewed base requires sourceWorkspaceId");
      const evidence = review.sourceWorkspaceId
        ? await new DevelopmentReview(this.deps.registry).prepareAcceptance(
            ownership.lead.roomWorkspaceId,
            workspaceId,
            review.sourceWorkspaceId,
            headSha,
            review.reviewedBaseSha,
          )
        : record.developmentEvidence;
      if (!evidence)
        throw new Error(
          "Capture the exact reviewed task tip or name its reviewed source before accepting",
        );
      if (evidence.headSha !== headSha)
        throw new Error("Completion must name the exact reviewed tip");
      if (review.evidenceId && evidence.id !== review.evidenceId)
        throw new Error("Reviewed capture changed");
      const source = await this.reviewedSource(record, evidence);
      if (record.archivedAt) throw new Error("Completion requires a live reviewed checkout");
      const stat = await labIdentity(record, this.deps.validateManagedDependencyReceipt);
      const agents = await this.deps.agents(workspaceId);
      assertTaskSessionEvidence(agents, ownership);
      this.deps.gate.watch(workspaceId, agents.ids);
      this.deps.gate.assertSettled(workspaceId);
      const task: WorkspaceTaskFinalization = {
        id: randomUUID(),
        phase: "pending",
        workspaceId,
        serverId: this.deps.serverId,
        root: record.worktreeRoot,
        rootDevice: stat.dev,
        rootInode: stat.ino,
        branch: record.branch,
        headSha,
        sourceWorkspaceId: evidence.sourceWorkspaceId,
        repository: evidence.repository,
        evidenceId: evidence.id,
        appliedRevision: "",
        ownershipProof: ownership.proof,
        ownershipRevision: ownership.revision,
        disposableRoots: [],
        lead: ownership.lead,
        approvedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await this.validateDeclaration(task, record, false);
      const acceptedRecord = { ...record, developmentEvidence: evidence };
      const completion: WorkspaceTaskCompletion = {
        task,
        scopeRevision: revision(createPersistedWorkspaceRecord(acceptedRecord)),
        agentIds: agents.ids,
        inventoryPending: true,
        state: "pending",
        attempts: 0,
        nextAttemptAt: new Date().toISOString(),
      };
      const before = revision(record);
      if (
        activity !== this.deps.gate.revision(workspaceId) ||
        (await this.deps.owner(record)).revision !== ownership.revision ||
        (await repository(await this.record(source.workspaceId))) !== evidence.repository
      )
        throw new Error("New work invalidated completion declaration");
      await this.validateDeclaration(task, record, false);
      const currentRoot = await labIdentity(record, this.deps.validateManagedDependencyReceipt);
      if (currentRoot.dev !== task.rootDevice || currentRoot.ino !== task.rootInode)
        throw new Error("Task checkout identity changed during acceptance");
      this.deps.gate.bindCompletion(workspaceId, task.id);
      const commit = this.deps.registry.commitLeadAssociationMutation?.bind(this.deps.registry);
      if (!commit) throw new Error("Atomic task acceptance is unavailable on this host");
      await commit(
        (records) => {
          const current = records.get(workspaceId);
          if (
            !current ||
            revision(current) !== before ||
            digest(records.get(source.workspaceId)) !== digest(source) ||
            digest(records.get(parent.workspaceId)) !== digest(parent) ||
            activity !== this.deps.gate.revision(workspaceId)
          )
            throw new Error("Task, source or owning room changed during acceptance");
          return [
            {
              ...current,
              developmentEvidence: evidence,
              taskCompletion: completion,
              taskCompletionReview: undefined,
            },
          ];
        },
        async () => {
          if (
            activity !== this.deps.gate.revision(workspaceId) ||
            (await this.deps.owner(record)).revision !== ownership.revision
          )
            throw new Error("Task owner or activity changed during acceptance");
          await this.validateDeclaration(task, record, false);
          if ((await repository(source)) !== evidence.repository)
            throw new Error("Reviewed source identity changed");
        },
      );
      return this.acceptedInventory(acceptedRecord, completion, review);
    });
  }

  private async purgeRetiredWorkerRecords(workspaceId: string, taskId: string) {
    const record = await this.record(workspaceId);
    const task = record.taskFinalization;
    const ids = task?.pendingWorkerRecordDeletion;
    if (
      task?.id !== taskId ||
      task.phase !== "retired" ||
      !ids?.length ||
      !record.archivedAt ||
      !this.deps.purgeWorkerRecords
    )
      return task;
    let error: string | undefined;
    try {
      const inventory = await this.deps.agents(workspaceId);
      await this.deps.assertIdle(
        record,
        ids.filter((id) => inventory.ids.includes(id)),
      );
      await this.deps.purgeWorkerRecords(workspaceId, ids);
    } catch (failure) {
      error =
        failure instanceof Error
          ? failure.message || failure.name
          : String(failure) || "Cleanup failed";
    }
    const updated = await this.deps.registry.update(workspaceId, (current) => {
      if (
        current.taskFinalization?.id !== taskId ||
        current.taskFinalization.phase !== "retired" ||
        digest(current.taskFinalization.pendingWorkerRecordDeletion ?? []) !== digest(ids)
      )
        return current;
      return {
        ...current,
        taskFinalization: {
          ...current.taskFinalization,
          pendingWorkerRecordDeletion: error ? ids : undefined,
          workerRecordDeletionError: error,
          updatedAt: new Date().toISOString(),
        },
      };
    });
    return updated?.taskFinalization;
  }

  private async retryDue(
    workspaceId: string,
    intent: WorkspaceTaskCompletion,
    now: number,
    relevant: ReadonlySet<string>,
  ) {
    if (intent.state === "retired") return false;
    if (this.waitingOutputs.has(workspaceId))
      return !(await this.unchangedOutput(workspaceId, intent, now));
    if (intent.reason === TASK_IN_USE) {
      if ((this.consumerProbes.get(workspaceId) ?? 0) > now && !relevant.has(workspaceId))
        return false;
      try {
        await this.deps.assertNoConsumers(intent.task.root);
      } catch (error) {
        if (error instanceof Error && error.message === TASK_IN_USE) {
          this.consumerProbes.set(workspaceId, now + 300000);
          return false;
        }
      }
      this.consumerProbes.delete(workspaceId);
      return true;
    }
    if (relevant.has(workspaceId)) return true;
    // A restart drops the in-memory stamp. Rebuild it instead of sleeping for the long interval.
    const remaining = Date.parse(intent.nextAttemptAt) - now;
    return !(remaining > 0 && remaining <= 300_000);
  }

  private async resumeCleanupJournals(
    record: PersistedWorkspaceRecord,
    now: number,
    relevantWorkspaces: ReadonlySet<string>,
  ) {
    const retired = record.taskFinalization;
    if (record.pendingTaskBranch && record.pendingTaskBranch.retryAfter <= now) {
      await resumeBranchRemoval(this.deps.registry, record.workspaceId, now).catch(() => {
        // Independent per workspace. The journal backs off on Git errors.
      });
    }
    if (
      retired?.phase === "retired" &&
      retired.pendingWorkerRecordDeletion?.length &&
      this.deps.purgeWorkerRecords &&
      (!retired.workerRecordDeletionError ||
        Date.parse(retired.updatedAt) + 60_000 <= now ||
        relevantWorkspaces.has(record.workspaceId))
    ) {
      await this.deps
        .exclusive(record.workspaceId, () =>
          this.purgeRetiredWorkerRecords(record.workspaceId, retired.id),
        )
        .catch(() => {
          // The durable marker remains, including if the lock or registry is unavailable.
        });
    }
  }

  /** The daemon owns retries; no client connection or expiring preview is retained. */
  async reconcileCompletions(
    now = Date.now(),
    relevantWorkspaces: ReadonlySet<string> = new Set(),
  ) {
    for (const record of await this.deps.registry.listAll()) {
      const intent = record.taskCompletion;
      const retired = record.taskFinalization;
      await this.resumeCleanupJournals(record, now, relevantWorkspaces);
      // An explicit workspace archive has already removed the checkout.
      // Keep replaying durable finalization journals, including worker cleanup.
      if (record.archivedAt || !intent || intent.state !== "blocked")
        this.waitingOutputs.delete(record.workspaceId);
      if (record.archivedAt && !retired) continue;
      if (!intent || intent.state === "invalidated") {
        await this.reviewMissingDeclaration(record);
        continue;
      }
      if (!(await this.retryDue(record.workspaceId, intent, now, relevantWorkspaces))) continue;
      this.waitingOutputs.delete(record.workspaceId);
      await this.reconcileCompletion(record, intent, now);
    }
  }

  /** A reminder grants no completion or removal authority; settled reviews stop all delivery work. */
  private async discoverMissingDeclaration(record: PersistedWorkspaceRecord) {
    const evidence = record.developmentEvidence;
    if (!evidence || record.archivedAt || record.taskFinalization?.phase === "retired") return;
    if (
      record.taskCompletionReview?.evidenceId === evidence.id &&
      (record.taskCompletionReview.state === "suppressed" ||
        record.taskCompletionReview.notification !== "pending")
    )
      return;
    try {
      assertEligible(record, this.deps.serverId);
      this.deps.gate.assertCompletionSupport?.();
      const source = await this.record(evidence.sourceWorkspaceId);
      const applied = await this.releaseRevision(source);
      const ownership = await this.deps.owner(record);
      const agents = await this.deps.agents(record.workspaceId);
      this.deps.gate.watch(record.workspaceId, agents.ids);
      const activity = this.deps.gate.revision(record.workspaceId);
      await this.verifyReminderScope(record, source, applied);
      const previous = record.taskCompletionReview;
      const sameReview =
        previous?.evidenceId === evidence.id && digest(previous.lead) === digest(ownership.lead);
      const review: WorkspaceTaskCompletionReview = {
        id: sameReview ? previous.id : randomUUID(),
        evidenceId: evidence.id,
        headSha: evidence.headSha,
        lead: ownership.lead,
        ownershipRevision: ownership.revision,
        state: "review-needed",
        reason:
          applied === null
            ? "Reviewed task is integrated; explicit whole-task completion is missing"
            : "Reviewed task is integrated and applied; explicit whole-task completion is missing",
        notification: "pending",
      };
      return {
        review,
        agents,
        activity,
        applied,
        sourceWorkspaceId: evidence.sourceWorkspaceId,
      };
    } catch {
      // Missing applied/ownership proof is ineligible, never completion evidence.
      return;
    }
  }

  private async verifyReminderScope(
    record: EligibleTask,
    source: PersistedWorkspaceRecord,
    applied: string | null,
  ) {
    const evidence = record.developmentEvidence;
    if (!evidence) throw new Error("Task review capture is missing");
    const stat = await labIdentity(record, this.deps.validateManagedDependencyReceipt);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (await realpath(record.worktreeRoot)) !== record.worktreeRoot
    )
      throw new Error("Task reminder scope changed");
    const integration = await taskIntegrationRef(source.cwd);
    const worktrees = await git(source.cwd, "worktree", "list", "--porcelain");
    if (!worktrees.split("\n").includes(`worktree ${record.worktreeRoot}`))
      throw new Error("Task reminder scope changed");
    if (
      source.archivedAt ||
      source.cwd !== record.mainRepoRoot ||
      (await repository(source)) !== evidence.repository ||
      (await repository(record)) !== evidence.repository ||
      (await git(record.worktreeRoot, "rev-parse", "HEAD")) !== evidence.headSha ||
      (await git(record.worktreeRoot, "branch", "--show-current")) !== record.branch ||
      (await git(source.cwd, "symbolic-ref", "HEAD")) !== integration
    )
      throw new Error("Task reminder scope changed");
    await taskIntegration(source.cwd, evidence.headSha, integration, applied === null);
    if (applied !== null)
      await git(source.cwd, "merge-base", "--is-ancestor", evidence.headSha, applied);
  }

  private async reviewMissingDeclaration(record: PersistedWorkspaceRecord) {
    const proof = await this.discoverMissingDeclaration(record);
    if (!proof) return;
    const { review, agents, activity, applied } = proof;
    const canceled =
      this.deps.gate.isCompletionCanceled(review.id) ||
      (await this.deps.gate.completionCanceled?.(review.id));
    if (canceled) {
      review.state = "suppressed";
      review.blocker = "New task activity durably suppressed this capture";
    }
    // Share the declaration's durable new-work revocation, without declaring completion.
    this.deps.gate.bindCompletion(record.workspaceId, review.id);
    const current = await this.deps.registry.update(record.workspaceId, (r) => {
      if (
        revision(r) !== revision(record) ||
        (r.taskCompletion && r.taskCompletion.state !== "invalidated") ||
        activity !== this.deps.gate.revision(record.workspaceId)
      )
        return r;
      return { ...r, taskCompletionReview: review };
    });
    if (
      !current ||
      current.taskCompletionReview?.id !== review.id ||
      current.taskCompletionReview.state !== "review-needed" ||
      (current.taskCompletion && current.taskCompletion.state !== "invalidated")
    )
      return;
    // The delivery port owns a durable dedup receipt. An uncertain provider acceptance
    // remains operator-visible rather than creating repeated background model turns.
    try {
      await this.deps.assertIdle(record, agents.ids);
      this.deps.gate.assertSettled(record.workspaceId);
    } catch (error) {
      const blocker = error instanceof Error ? error.message : String(error);
      await this.deps.registry.update(record.workspaceId, (r) => {
        if (r.taskCompletionReview?.id !== review.id) return r;
        return { ...r, taskCompletionReview: { ...r.taskCompletionReview, blocker } };
      });
      return;
    }
    if (!this.deps.notifyReview) return;
    let notification: WorkspaceTaskCompletionReview["notification"] = "delivered";
    let notificationError: string | undefined;
    let deliveryOpen = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const currentReview = async () => {
      if (!deliveryOpen || activity !== this.deps.gate.revision(record.workspaceId)) return false;
      const latest = await this.record(record.workspaceId);
      if (!pendingReview(latest, review)) return false;
      const owner = await this.deps.owner(latest);
      const inventory = await this.deps.agents(record.workspaceId);
      await this.deps.assertIdle(latest, inventory.ids);
      this.deps.gate.assertSettled(record.workspaceId);
      const source = await this.record(proof.sourceWorkspaceId);
      const stillApplied = (await this.releaseRevision(source)) === applied;
      assertEligible(latest, this.deps.serverId);
      await this.verifyReminderScope(latest, source, applied);
      const finalRecord = await this.record(record.workspaceId);
      return (
        deliveryOpen &&
        stillApplied &&
        owner.revision === review.ownershipRevision &&
        revision(finalRecord) === revision(record) &&
        pendingReview(finalRecord, review) &&
        activity === this.deps.gate.revision(record.workspaceId)
      );
    };
    try {
      await Promise.race([
        this.deps.notifyReview(review, record.workspaceId, currentReview),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("Completion review delivery outcome unknown after 5 seconds")),
            5_000,
          );
          timer.unref();
        }),
      ]);
    } catch (error) {
      notification = "unknown";
      notificationError = error instanceof Error ? error.message : String(error);
    } finally {
      deliveryOpen = false;
      if (timer) clearTimeout(timer);
    }
    await this.deps.registry.update(record.workspaceId, (r) => {
      if (r.taskCompletionReview?.id !== review.id) return r;
      return {
        ...r,
        taskCompletionReview: { ...r.taskCompletionReview, notification, notificationError },
      };
    });
  }

  private async completionScopeChanged(
    record: PersistedWorkspaceRecord,
    intent: WorkspaceTaskCompletion,
  ) {
    const ownership = await this.deps.owner(record);
    const agents = await this.deps.agents(record.workspaceId);
    const frozen = intent.task;
    // A role transfer racing this pass is transient. Re-resolve it next pass.
    if (ownership.revision !== frozen.ownershipRevision)
      throw Error("Lead changed during cleanup; retrying");
    const removed = await absent(frozen.root);
    if (removed) {
      const source = await this.record(frozen.sourceWorkspaceId);
      const ref = await git(
        source.cwd,
        "for-each-ref",
        "--format=%(objectname)",
        `refs/heads/${frozen.branch}`,
      );
      if (ref && ref !== frozen.headSha) return true;
    }
    return (
      this.deps.gate.isCompletionCanceled(intent.task.id) ||
      (await this.deps.gate.completionCanceled?.(intent.task.id)) ||
      (!removed && !matchesCompletionScope(record, intent.scopeRevision)) ||
      digest(agents.ids) !== digest(intent.agentIds) ||
      (!removed && (await git(frozen.root, "rev-parse", "HEAD")) !== frozen.headSha)
    );
  }

  private async reconcileCompletion(
    record: PersistedWorkspaceRecord,
    intent: WorkspaceTaskCompletion,
    now: number,
  ) {
    let state: WorkspaceTaskCompletion["state"] = "blocked";
    let reason: string | undefined;
    try {
      const frozen = intent.task;
      // Once retirement is durable, the exact worker-deletion journal may already
      // have removed records used for the original ownership/inventory proof.
      if (
        record.taskFinalization?.phase === "retired" &&
        sameCompletionScope(record.taskFinalization, frozen)
      ) {
        state = "retired";
      } else {
        intent = await this.currentOwner(record, intent);
        if (await this.completionScopeChanged(record, intent)) {
          state = "invalidated";
          throw new Error("Completion scope changed; declare the reviewed task again");
        }
        if (intent.inventoryPending) {
          const inventory = await disposableRoots(
            frozen.root,
            record.workspaceId,
            this.deps.validateManagedDependencyReceipt,
            record.managedDependencyPreparation,
            this.deps.validateFailedDependencyScratch,
            record.taskCompletion,
            this.isNekoProject(record),
          );
          if (await this.completionScopeChanged(record, intent))
            throw new Error("Completion scope changed during inventory");
          intent = {
            ...intent,
            inventoryPending: false,
            task: {
              ...intent.task,
              disposableRoots: inventory.roots,
              managedDependencyReceiptDigest: inventory.managedDependencyReceiptDigest,
              retainedConfigBlob: inventory.retainedConfigBlob,
            },
          };
          await this.deps.registry.update(record.workspaceId, (r) => {
            if (
              r.taskCompletion?.task.id !== intent.task.id ||
              r.taskCompletion.state === "invalidated" ||
              r.taskCompletion.outputReview?.snapshot !== intent.outputReview?.snapshot ||
              this.deps.gate.isCompletionCanceled(intent.task.id) ||
              !matchesCompletionScope(r, intent.scopeRevision)
            )
              throw new Error("Task changed during accepted inventory");
            return { ...r, taskCompletion: intent };
          });
        }
        const activity = this.deps.gate.revision(record.workspaceId);
        const principal = {};
        const preview = await this.inspect(principal, record.workspaceId);
        if (!preview.previewToken || !preview.task || preview.blockers.length)
          throw new Error(preview.blockers.join("; "));
        if (!sameCompletionScope(preview.task, intent.task)) {
          this.previews.delete(preview.previewToken);
          if (preview.task.ownershipRevision !== intent.task.ownershipRevision)
            throw Error("Lead changed during cleanup; retrying");
          state = "invalidated";
          throw new Error("Reviewed output or tip changed; completion invalidated");
        }
        const result = await this.apply(
          principal,
          preview.previewToken,
          () => this.deps.gate.revision(record.workspaceId) === activity,
          intent.task.id,
        );
        state = result.phase === "retired" ? "retired" : "blocked";
        reason = result.reason;
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
      if (error instanceof IgnoredTaskDataError || error instanceof UnpublishedTaskDataError) {
        const stamp = await blockerStamp(intent.task.root, error.paths).catch(() => undefined);
        if (stamp)
          this.waitingOutputs.set(record.workspaceId, {
            id: intent.task.id,
            paths: error.paths,
            stamp,
            until: now + 3600000,
            probe: now + 60000,
          });
      }
    }
    const updated = await this.deps.registry.update(record.workspaceId, (r) => {
      if (
        r.taskCompletion?.task.id !== intent.task.id ||
        r.taskCompletion.state === "invalidated" ||
        r.taskCompletion.outputReview?.snapshot !== intent.outputReview?.snapshot
      )
        return r;
      return {
        ...r,
        taskCompletion: {
          ...intent,
          state,
          reason,
          attempts: intent.attempts + 1,
          nextAttemptAt: new Date(
            this.waitingOutputs.get(record.workspaceId)?.until ??
              now + Math.min(300_000, 5_000 * 2 ** Math.min(intent.attempts, 6)),
          ).toISOString(),
        },
      };
    });
    if (reason === TASK_IN_USE) this.consumerProbes.set(record.workspaceId, now + 300000);
    this.reportRetry(record.workspaceId, intent, updated?.taskCompletion);
  }

  private reportRetry(
    workspaceId: string,
    intent: WorkspaceTaskCompletion,
    saved: WorkspaceTaskCompletion | undefined,
  ) {
    if (
      saved?.task.id === intent.task.id &&
      saved.attempts === intent.attempts + 1 &&
      (saved.state !== intent.state || saved.reason !== intent.reason || saved.attempts % 12 === 0)
    ) {
      this.deps.reportCompletion?.({
        workspaceId,
        state: saved.state,
        attempts: saved.attempts,
        reason: saved.reason?.slice(0, 512),
        nextAttemptAt: saved.state === "blocked" ? saved.nextAttemptAt : undefined,
      });
    }
  }

  async apply(principal: object, token: string, authorized: () => boolean, completionId?: string) {
    const preview = this.previews.get(token);
    if (
      !preview ||
      preview.principal !== principal ||
      preview.expires < Date.now() ||
      !authorized()
    )
      throw new Error("Task completion preview expired or principal changed; inspect again");
    this.previews.delete(token);
    const task = preview.task;
    return this.deps.exclusive(task.workspaceId, async () => {
      const lease = this.deps.gate.enter(task.workspaceId);
      let saved = false;
      const current = () =>
        !lease.signal.aborted &&
        authorized() &&
        Date.now() < preview.expires &&
        this.deps.gate.revision(task.workspaceId) === preview.activity;
      const checkpoint = async () => {
        if (completionId && (await this.deps.gate.completionCanceled?.(completionId)))
          throw new Error("Completion was durably canceled by new work");
        if (!current())
          throw new Error("Task completion approval invalidated by new work or caller change");
        await this.deps.assertIdle(await this.record(task.workspaceId), preview.agents.ids);
        if (!current()) throw new Error("Task completion approval invalidated");
      };
      const write = async (
        phase: WorkspaceTaskFinalization["phase"],
        reason?: string,
        pendingWorkerRecordDeletion?: string[],
      ) => {
        const next = {
          ...task,
          phase,
          updatedAt: new Date().toISOString(),
          ...(reason ? { reason } : {}),
          ...(pendingWorkerRecordDeletion?.length ? { pendingWorkerRecordDeletion } : {}),
        };
        await this.deps.registry.update(task.workspaceId, (r) => ({
          ...r,
          taskFinalization: next,
        }));
        saved = true;
        return next;
      };
      try {
        const record = await this.record(task.workspaceId);
        if (
          revision(record) !== preview.recordRevision ||
          digest(await this.deps.agents(task.workspaceId)) !== digest(preview.agents)
        )
          throw new Error("Task scope or activity changed; inspect again");
        await checkpoint();
        await this.unchanged(task, await absent(task.root));
        await write("pending");
        await this.deps.closeIdle(preview.agents.ids, current);
        await checkpoint();
        await this.deps.assertNoConsumers(task.root);
        await checkpoint();
        if (!(await absent(task.root))) {
          await this.unchanged(task, false);
          await write("archiving");
          await checkpoint();
          lease.commit();
          await archiveWithoutCaches(task, () => this.deps.archive(task.workspaceId));
        }
        const source = await this.unchanged(task, true);
        await write("branch-pending");
        if (!current()) throw new Error("Finalization caller or activity changed; branch retained");
        await this.deps.assertNoConsumers(task.root);
        const refs = await git(
          source.cwd,
          "for-each-ref",
          "--format=%(objectname)",
          `refs/heads/${task.branch}`,
        );
        if (refs) {
          if (refs !== task.headSha) throw new Error("Task branch advanced; branch was preserved");
          await removeIntegratedBranch(
            source.cwd,
            task.branch,
            task.headSha,
            (await this.releaseRevision(source)) === null ? task.appliedRevision : undefined,
            task.appliedRevision,
          );
        }
        if (
          await git(source.cwd, "for-each-ref", "--format=%(refname)", `refs/heads/${task.branch}`)
        )
          throw new Error("Task branch remains");
        await checkpoint();
        const nativeCleaned = await this.deps.cleanNativeWorkerSessions?.(
          task.workspaceId,
          preview.agents.ids,
        );
        const retired = await write("retired", undefined, nativeCleaned);
        // Record the exact list before the first local deletion. A crash here (or
        // halfway through the list) must not re-run provider deletion or need the
        // old worker records to re-prove ownership.
        if (!nativeCleaned?.length) return retired;
        try {
          return (await this.purgeRetiredWorkerRecords(task.workspaceId, task.id)) ?? retired;
        } catch {
          return retired;
        }
      } catch (error) {
        if (!saved) throw error;
        return await write(
          lease.signal.aborted ? "invalidated" : "blocked",
          error instanceof Error ? error.message : "Task finalization failed; inspect before retry",
        );
      } finally {
        lease.close();
      }
    });
  }
}
