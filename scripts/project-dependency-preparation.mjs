// One engine for verified independent reuse; this entry has no maintenance/cleanup authority.
import { isDeepStrictEqual } from "node:util";
import { verifyOwnedTaskDependencyScratch } from "./owned-task-dependency-scratch.mjs";
import { isProjectDependencyStageInUse } from "./project-dependency-staging.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  prepareDependencies,
  cloneDependencyEntries,
  verifyExactDependencyTree,
  assertEmptyDependencies,
  dependencyInputs,
  verifyPreparedDependencyReceipt,
  selectDependencyEntries,
} from "./dev-update-dependencies.mjs";
import { enterProjectDependencyKernelFence } from "./project-dependency-kernel-fence.mjs";
import {
  hasFullyPromotedDependencyStage,
  openProjectDependencyStage,
} from "./project-dependency-staging.mjs";
import { hash, serializeAtomicJson, verifyRelease } from "./dev-update-store.mjs";

const contextMaxBytes = 64 * 1024;
export const projectReceiptMaxBytes = 64 * 1024 ** 2;
export const projectReceiptMaxEntries = 200_000;

function sameFileState(a, b) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

async function readPrivateFile(file, maximum) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.uid !== process.getuid?.() ||
      stat.size > maximum ||
      (await fs.realpath(file)) !== file
    )
      throw Error("Invalid preparation transaction");
    const bytes = Buffer.allocUnsafe(stat.size);
    let position = 0;
    while (position < bytes.length) {
      const { bytesRead } = await handle.read(bytes, position, bytes.length - position, position);
      if (!bytesRead) throw Error("Preparation transaction changed during read");
      position += bytesRead;
    }
    if ((await fs.realpath(file)) !== file)
      throw Error("Preparation transaction changed during read");
    const after = await handle.stat();
    if (!sameFileState(stat, after) || !sameFileState(after, await fs.lstat(file)))
      throw Error("Preparation transaction changed during read");
    return { bytes, dev: stat.dev, ino: stat.ino };
  } finally {
    await handle.close();
  }
}
function assertProjectReceipt(value) {
  if (
    value?.schemaVersion !== 1 ||
    !value.entries ||
    typeof value.entries !== "object" ||
    Array.isArray(value.entries)
  )
    throw Error("Invalid managed dependency receipt");
  const count = Object.keys(value.entries).length;
  if (!count || count > projectReceiptMaxEntries)
    throw Error("Managed dependency receipt exceeds its entry budget or has no dependencies");
}
export async function readProjectDependencyReceipt(file) {
  const proof = await readPrivateFile(file, projectReceiptMaxBytes);
  const value = JSON.parse(proof.bytes.toString("utf8"));
  assertProjectReceipt(value);
  return { value, sha256: hash(proof.bytes), dev: proof.dev, ino: proof.ino };
}
export function serializeProjectDependencyTransaction(context, receipt) {
  assertProjectReceipt(receipt);
  const receiptText = serializeAtomicJson(receipt);
  if (Buffer.byteLength(receiptText) > projectReceiptMaxBytes)
    throw Error("Managed dependency receipt exceeds its byte budget");
  const anchorText = serializeAtomicJson({ context, receipt });
  if (Buffer.byteLength(anchorText) > projectReceiptMaxBytes)
    throw Error("Managed dependency retry anchor exceeds its byte budget");
  return { receiptText, anchorText };
}
const packagedServerRoot = ["node_modules", "@getpaseo", "server", "dist", "server"];

/** A trusted packaged Session emits its own module parent into the issued
 * context. Resolve that one virtual directory to the containing physical
 * Resources fence; never reinterpret arbitrary configured ASAR paths. */
export async function physicalPreparationProtection(
  value,
  resources = process.versions.electron ? process.resourcesPath : undefined,
) {
  if (typeof resources === "string" && path.isAbsolute(resources)) {
    const archive = path.join(resources, "app.asar");
    const server = path.join(archive, ...packagedServerRoot);
    if (value === server || value === server + path.sep) {
      const [dirInfo, archiveInfo, physicalResources, physicalArchive] = await Promise.all([
        fs.lstat(resources),
        fs.lstat(archive),
        fs.realpath(resources),
        fs.realpath(archive),
      ]);
      if (
        !dirInfo.isDirectory() ||
        !archiveInfo.isFile() ||
        physicalResources !== resources ||
        physicalArchive !== archive
      )
        throw Error("Packaged dependency protection is not physical");
      return resources;
    }
  }
  return fs.realpath(value);
}

async function validateTarget(contextFile, context) {
  const { preparation: prep, recipe } = context;
  const root = prep.root;
  const stat = await fs.lstat(root);
  if (
    (await fs.realpath(root)) !== root ||
    !stat.isDirectory() ||
    stat.dev !== prep.rootDev ||
    stat.ino !== prep.rootIno ||
    !recipe?.donor
  )
    throw Error("Preparation root or recipe changed");
  const contextDirectory = path.dirname(contextFile);
  const home = path.dirname(contextDirectory);
  // The daemon's canonical default placement is home/worktrees/<project>/<task>.
  // The issued inode must match above. Do not exempt custom paths, symlinks,
  // the dependency donor, or any other protected directory inside daemon home.
  const defaultDaemonWorktree =
    path.basename(contextDirectory) === "dependency-preparations" &&
    path.basename(contextFile) === prep.preparationId + ".json" &&
    path.dirname(path.dirname(root)) === path.join(home, "worktrees");
  for (const value of context.protectedRoots) {
    const protectedRoot = await physicalPreparationProtection(value).catch(() => {
      throw Error("Dependency protection path unavailable");
    });
    if (defaultDaemonWorktree && value === home && protectedRoot === home) continue;
    // A protected packaged runtime is never the exempt source checkout.
    if (protectedRoot === prep.sourceRoot && protectedRoot !== process.resourcesPath) continue;
    if (
      root === protectedRoot ||
      root.startsWith(protectedRoot + path.sep) ||
      protectedRoot.startsWith(root + path.sep)
    )
      throw Error("Task overlaps protected host data");
  }
}
const typedFailures = new Map([
  ["EACCES", "filesystem_permission"],
  ["EPERM", "filesystem_permission"],
  ["OWNED_SCRATCH_BLOCKED", "scratch_unconfirmed"],
  ["DEPENDENCY_SCRATCH_ACTIVE", "scratch_active"],
  ["DEPENDENCY_SCRATCH_PROBE_FAILED", "scratch_probe_failed"],
  ["ENOSPC", "disk_reserve"],
  ["UNVERIFIED_PREPARATION_BUILD", "preparation_build_unverified"],
]);
export function projectDependencyFailureProbe(error) {
  if (
    error?.code !== "DEPENDENCY_SCRATCH_PROBE_FAILED" ||
    !["ps", "lsof"].includes(error.probe) ||
    !["timeout", "permission", "process_error"].includes(error.probeFailure)
  )
    return undefined;
  return { command: error.probe, reason: error.probeFailure };
}

const phaseFailures = new Map([
  ["context", "task_path"],
  ["donor", "donor_invalid"],
  ["inputs", "inputs_changed"],
  ["clone", "clone_failed"],
  ["prior-tree", "prior_tree"],
  ["publish", "receipt_publish"],
]);

// Only the machine code crosses the daemon boundary. Raw fs/Git stderr can
// contain host paths and repository-controlled strings.
export function projectDependencyFailureCode(error, phase) {
  const summary = typeof error?.message === "string" ? error.message : "";
  if (summary === "Dependency protection path unavailable") return "protected_path_unavailable";
  const typed = typedFailures.get(error?.code);
  if (typed) return typed;
  if (summary === "Insufficient dependency clone disk reserve") return "disk_reserve";
  if (
    error?.code === "UNREVIEWED_INSTALL_HOOK" ||
    /^(?:Frozen package\.json|Dependency inputs changed|Dependency input is not|Preparation retry inputs changed|Preparation inputs changed)/.test(
      summary,
    )
  )
    return "inputs_changed";
  if (
    /^(?:Release approval digest changed|Invalid release manifest|Release contents changed|Release escapes staging directory|Donor dependency input missing|Verified donor has no dependency artifacts|Preparation donor entries changed)/.test(
      summary,
    )
  )
    return "donor_invalid";
  if (summary === "Task overlaps protected host data") return "task_path";
  return phaseFailures.get(phase) ?? "donor_or_clone";
}

async function publishExactText(file, text) {
  // Publishing an issued receipt must never replace unrelated bytes, even
  // if an uncoordinated writer appears after preflight.
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.link(temporary, file).catch(async (error) => {
      if (error.code !== "EEXIST") throw error;
      const current = await readPrivateFile(file, projectReceiptMaxBytes);
      if (!current.bytes.equals(Buffer.from(text)))
        throw Error("Preparation publication already has different exact bytes");
    });
  } finally {
    await fs.unlink(temporary);
    const parent = await fs.open(path.dirname(file), "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  }
}

async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function kernelFenceContext(contextFile, context, issued, syncParents = false) {
  const { preparation, recipe } = context;
  const root = preparation.root;
  const inputs = await dependencyInputs(root);
  const binding = {
    preparationId: preparation.preparationId,
    generation: preparation.generation,
    contextDigest: hash(issued),
    donorDigest: recipe.donor.digest,
    inputsDigest: hash(JSON.stringify(inputs)),
    root,
    dev: preparation.rootDev,
    ino: preparation.rootIno,
  };
  const beforeAdopting = async () => {
    await validateTarget(contextFile, context);
    const observed = await readPrivateFile(contextFile, contextMaxBytes);
    if (
      !observed.bytes.equals(issued) ||
      hash(JSON.stringify(await dependencyInputs(root))) !== binding.inputsDigest
    )
      throw Error("Exact registered dependency fence binding changed");
    const registry = path.join(path.dirname(contextFile), "owned-scratch-v1");
    const intent = path.join(registry, `${preparation.preparationId}.publishing.json`);
    if (!(await exists(intent))) {
      await assertEmptyDependencies(root);
      return;
    }
    const anchor = path.join(root, ".lab", "project-dependency-preparation.json");
    const saved = JSON.parse(
      (await readPrivateFile(anchor, projectReceiptMaxBytes)).bytes.toString("utf8"),
    );
    if (JSON.stringify(saved.context) !== JSON.stringify(context))
      throw Error("Exact dependency publication anchor changed");
    assertProjectReceipt(saved.receipt);
    await hasFullyPromotedDependencyStage({
      root,
      registry,
      entries: saved.receipt.entries,
      syncParents,
      binding: {
        id: preparation.preparationId,
        generation: preparation.generation,
        contextDigest: hash(Buffer.concat([issued, Buffer.from("\0" + JSON.stringify(inputs))])),
        donorDigest: recipe.donor.digest,
      },
    }).catch((error) => {
      if (error.code === "ENOENT")
        throw Error("Interrupted dependency publication requires preservation");
      throw error;
    });
  };
  return {
    root,
    binding,
    authority: path.join(path.dirname(contextFile), "writer-kernel-v1"),
    beforeAdopting,
  };
}

export async function probeProjectDependencyFence(contextFile) {
  const issued = (await readPrivateFile(contextFile, contextMaxBytes)).bytes;
  const context = JSON.parse(issued.toString("utf8"));
  await validateTarget(contextFile, context);
  await enterProjectDependencyKernelFence({
    ...(await kernelFenceContext(contextFile, context, issued)),
    probe: true,
  });
}

async function originalFailedScratchBindings(root, registry, prep, recipe, issued) {
  // A failed clone may predate later reviewed source edits. Inspect its original
  // host-attested writer binding, never rebind it to today's install inputs.
  const fenceFile = path.join(
    root,
    ".lab/dependency-writer-fences-v1",
    prep.preparationId + ".json",
  );
  const fence = JSON.parse((await readPrivateFile(fenceFile, 8192)).bytes.toString("utf8"));
  const writer = fence.binding;
  if (
    fence.schemaVersion !== 1 ||
    fence.kind !== "project-dependency-kernel-writer" ||
    writer?.preparationId !== prep.preparationId ||
    writer.generation !== prep.generation ||
    writer.contextDigest !== hash(issued) ||
    writer.donorDigest !== recipe.donor.digest ||
    writer.root !== root ||
    writer.dev !== prep.rootDev ||
    writer.ino !== prep.rootIno ||
    !/^[a-f0-9]{64}$/.test(writer.inputsDigest)
  )
    throw Error("Original failed dependency writer binding changed");
  const owner = JSON.parse(
    (await readPrivateFile(path.join(registry, prep.preparationId + ".json"), 8192)).bytes.toString(
      "utf8",
    ),
  );
  const binding = owner.binding;
  if (
    binding?.id !== prep.preparationId ||
    binding.generation !== prep.generation ||
    binding.donorDigest !== recipe.donor.digest ||
    !/^[a-f0-9]{64}$/.test(binding.contextDigest)
  )
    throw Error("Original failed dependency scratch binding changed");
  return { writer, binding };
}

/** Inspect only an exact failed clone, under its original kernel admission.
 * No installer, clone, publication, reclaim, or receipt mutation is performed. */
export async function verifyFailedProjectDependencyScratch(contextFile, expectedPreparation) {
  const issued = (await readPrivateFile(contextFile, contextMaxBytes)).bytes;
  const context = JSON.parse(issued.toString("utf8"));
  const { preparation: prep, recipe } = context;
  if (
    !isDeepStrictEqual(prep, expectedPreparation) ||
    prep.state !== "issued" ||
    prep.writerState !== "closed" ||
    prep.receipt
  )
    throw Error("Failed dependency preparation context changed");
  await validateTarget(contextFile, context);
  const root = prep.root;
  const registry = path.join(path.dirname(contextFile), "owned-scratch-v1");
  for (const file of [
    path.join(registry, `${prep.preparationId}.publishing.json`),
    path.join(root, ".managed-dependencies.json"),
    path.join(root, ".lab/project-dependency-preparation.json"),
  ]) {
    if (await exists(file)) throw Error("Interrupted dependency publication requires preservation");
  }
  const { writer, binding } = await originalFailedScratchBindings(
    root,
    registry,
    prep,
    recipe,
    issued,
  );
  const kernel = await enterProjectDependencyKernelFence({
    root,
    binding: writer,
    authority: path.join(path.dirname(contextFile), "writer-kernel-v1"),
    beforeAdopting: async () => {
      await validateTarget(contextFile, context);
      await assertEmptyDependencies(root);
    },
  });
  if (!kernel) throw Error("Exclusive failed dependency inspection unavailable");
  async function current() {
    await kernel.assert();
    await validateTarget(contextFile, context);
    if (!(await readPrivateFile(contextFile, contextMaxBytes)).bytes.equals(issued))
      throw Error("Exact preparation context changed");
    return true;
  }
  try {
    await assertEmptyDependencies(root);
    const donor = await verifyRelease(recipe.releases, recipe.donor.id, recipe.donor.digest);
    await verifyOwnedTaskDependencyScratch({
      taskRoot: root,
      registry,
      token: prep.preparationId,
      binding,
      verifyDonor: async () => ({
        root: donor.root,
        digest: recipe.donor.digest,
        entries: selectDependencyEntries(donor.manifest),
      }),
      assertWriterClosed: current,
      assertReclaimExclusive: current,
      active: isProjectDependencyStageInUse,
    });
    await current();
  } finally {
    await kernel.close();
  }
}

export async function prepareProjectDependencies(
  contextFile,
  { signal, onWriter, onPhase = () => {} } = {},
) {
  onPhase("context");
  signal?.throwIfAborted();
  const issued = (await readPrivateFile(contextFile, contextMaxBytes)).bytes;
  const context = JSON.parse(issued.toString("utf8"));
  const { preparation: prep, recipe } = context;
  const root = prep.root;
  await validateTarget(contextFile, context);
  onPhase("prior-tree");
  const anchor = path.join(root, ".lab", "project-dependency-preparation.json");
  const receiptFile = path.join(root, ".managed-dependencies.json");
  const lockPath = path.join(root, ".managed-dependency-setup.lock");
  const usesKernel = process.platform === "darwin";
  // Do not even create a gate for an old unowned in-place dependency tree.
  if (usesKernel && !(await exists(anchor))) await assertEmptyDependencies(root);
  const kernel = usesKernel
    ? await enterProjectDependencyKernelFence(
        await kernelFenceContext(contextFile, context, issued, true),
      )
    : null;
  const legacy = kernel ? null : await fs.open(lockPath, "wx", 0o600);
  const lockIdentity = legacy ? await legacy.stat() : undefined;
  async function assertIssued() {
    await validateTarget(contextFile, context);
    if (!(await readPrivateFile(contextFile, contextMaxBytes)).bytes.equals(issued))
      throw Error("Exact preparation context changed");
    if (kernel) await kernel.assert();
    else if (!sameFileState(await fs.lstat(lockPath), lockIdentity))
      throw Error("Exact worker lock changed");
  }
  async function resumeExistingPreparation() {
    let pending;
    try {
      pending = JSON.parse(
        (await readPrivateFile(anchor, projectReceiptMaxBytes)).bytes.toString("utf8"),
      );
      if (!pending || typeof pending !== "object") throw Error("Invalid preparation retry anchor");
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
    if (JSON.stringify(pending.context) !== JSON.stringify(context))
      throw Error("Preparation retry context changed");
    const { receiptText } = serializeProjectDependencyTransaction(context, pending.receipt);
    if (JSON.stringify(pending.receipt.inputs) !== JSON.stringify(await dependencyInputs(root)))
      throw Error("Preparation retry inputs changed");
    onPhase("prior-tree");
    await verifyPreparedDependencyReceipt(root, recipe.releases, recipe.donor, pending.receipt);
    onPhase("publish");
    await assertIssued();
    await publishExactText(receiptFile, receiptText);
    return true;
  }
  async function releaseOwnLock() {
    if (kernel) return kernel.close();
    await legacy.close();
    const currentLock = await fs.lstat(lockPath);
    if (!sameFileState(lockIdentity, currentLock))
      throw Error("Exact dependency worker lock changed; it was kept");
    await fs.unlink(lockPath);
  }
  try {
    if (await resumeExistingPreparation()) return;
    // Never adopt a receipt which has no exact original transaction anchor.
    try {
      await fs.lstat(receiptFile);
      throw Error("Existing dependency receipt requires its original preparation transaction");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await assertEmptyDependencies(root);
    let receipt;
    let anchored = false;
    onPhase("reuse");
    const result = await prepareDependencies({
      source: root,
      releases: recipe.releases,
      donor: recipe.donor,
      allowInstall: false,
      metadataEquivalentDependencies: Boolean(recipe.metadataEquivalentDependencies),
      minFreeBytes: 8 * 1024 ** 3,
      signal,
      onWriter,
      ...(process.platform === "darwin"
        ? {
            async clone(plan) {
              const binding = {
                id: prep.preparationId,
                generation: prep.generation,
                contextDigest: hash(
                  Buffer.concat([issued, Buffer.from("\0" + JSON.stringify(receipt.inputs))]),
                ),
                donorDigest: recipe.donor.digest,
              };
              const registry = path.join(path.dirname(contextFile), "owned-scratch-v1");
              const openStage = async (closed) => {
                onPhase("scratch");
                await assertIssued();
                try {
                  return await openProjectDependencyStage({
                    root,
                    registry,
                    binding,
                    previousWriterClosed: closed,
                    assertReclaimExclusive: async () => {
                      if (!kernel) return false;
                      await assertIssued();
                      signal?.throwIfAborted();
                      return true;
                    },
                    donor: { root: plan.source, digest: recipe.donor.digest },
                    entries: plan.entries,
                  });
                } catch (error) {
                  if (
                    [
                      "EACCES",
                      "EPERM",
                      "ENOSPC",
                      "DEPENDENCY_SCRATCH_ACTIVE",
                      "DEPENDENCY_SCRATCH_PROBE_FAILED",
                    ].includes(error?.code)
                  )
                    throw error;
                  throw Object.assign(new Error("Owned dependency scratch cannot be proved idle"), {
                    code: "OWNED_SCRATCH_BLOCKED",
                    cause: error,
                  });
                }
              };
              let stage = await openStage(prep.writerState === "closed");
              let writerClosed = false;
              const clone = () => {
                onPhase("clone");
                return cloneDependencyEntries({
                  ...plan,
                  destination: stage.scratch,
                  writerFenceFd: kernel.fd,
                  async onWriter(state) {
                    writerClosed = state === "closed";
                    await onWriter?.(state);
                  },
                });
              };
              try {
                await clone();
              } catch (error) {
                // Reclaim only when the exact native writer emitted its close event.
                // If aborted, return to the daemon's bounded later retry instead.
                if (
                  !writerClosed ||
                  signal?.aborted ||
                  ["EACCES", "EPERM", "ENOSPC"].includes(error?.code)
                )
                  throw error;
                stage = await openStage(true);
                await clone();
              }
              signal?.throwIfAborted();
              await verifyExactDependencyTree(stage.scratch, plan.entries);
              onPhase("publish");
              await stage.publish({
                signal,
                onWriter,
                writerFenceFd: kernel.fd,
                beforePublish: async () => {
                  receipt.preparedAt = new Date().toISOString();
                  const { anchorText } = serializeProjectDependencyTransaction(context, receipt);
                  await publishExactText(anchor, anchorText);
                  anchored = true;
                },
                revalidate: async () => {
                  await assertIssued();
                  if (
                    JSON.stringify(receipt.inputs) !== JSON.stringify(await dependencyInputs(root))
                  )
                    throw Error("Preparation inputs changed during cloning");
                },
              });
            },
          }
        : {}),
      verify: async (...args) => {
        onPhase("donor");
        const sealed = await verifyRelease(...args);
        onPhase("inputs");
        return sealed;
      },
      beforeClone: (planned, inputs) => {
        onPhase("clone");
        receipt = {
          schemaVersion: 1,
          root,
          donor: planned.donor,
          inputs,
          entries: planned.entries,
          preparedAt: new Date().toISOString(),
          preparationId: prep.preparationId,
          generation: prep.generation,
          ...(planned.metadataEquivalence
            ? { metadataEquivalence: planned.metadataEquivalence }
            : {}),
        };
        serializeProjectDependencyTransaction(context, receipt);
      },
    });
    signal?.throwIfAborted();
    if (result.mode !== "reuse" || !receipt)
      throw Error("Project preparation requires verified independent reuse");
    if (JSON.stringify(receipt.inputs) !== JSON.stringify(await dependencyInputs(root)))
      throw Error("Preparation inputs changed during cloning");
    if (anchored) await verifyExactDependencyTree(root, receipt.entries);
    onPhase("publish");
    await assertIssued();
    if (!anchored) receipt.preparedAt = new Date().toISOString();
    const { receiptText, anchorText } = serializeProjectDependencyTransaction(context, receipt);
    await fs.mkdir(path.dirname(anchor), { recursive: true, mode: 0o700 });
    if ((await fs.realpath(path.dirname(anchor))) !== path.dirname(anchor))
      throw Error("Preparation transaction directory must not be an alias");
    await publishExactText(anchor, anchorText);
    await publishExactText(receiptFile, receiptText);
  } finally {
    await releaseOwnLock();
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  // The worker may load from app.asar. After imports resolve, use physical files
  // throughout the transaction so seals and CoW copies cover archive bytes.
  if (process.versions.electron) process.noAsar = true;
  const controller = new AbortController();
  process.on("SIGTERM", () => controller.abort(new Error("Preparation canceled or timed out")));
  const onWriter = process.send
    ? (state) =>
        new Promise((resolve, reject) =>
          process.send({ type: "dependency-writer", state }, (error) => {
            if (error) {
              reject(error);
              return;
            }
            resolve();
          }),
        )
    : undefined;
  if (process.argv[3] === "--probe-kernel-writer") {
    try {
      await probeProjectDependencyFence(process.argv[2]);
    } catch (error) {
      process.exitCode = error.code === "KERNEL_WRITER_BUSY" ? 75 : 1;
    }
  } else if (process.argv[3] === "--inspect-failed-scratch") {
    try {
      await verifyFailedProjectDependencyScratch(process.argv[2], JSON.parse(process.argv[4]));
    } catch (error) {
      console.error(String(error));
      process.exitCode = 1;
    }
  } else {
    let phase = "context";
    prepareProjectDependencies(process.argv[2], {
      signal: controller.signal,
      onWriter,
      onPhase: (next) => (phase = next),
    }).catch((error) => {
      const code = projectDependencyFailureCode(error, phase);
      if (process.send && process.connected)
        process.send(
          {
            type: "dependency-failure",
            code,
            stage: phase,
            ...(projectDependencyFailureProbe(error)
              ? { probe: projectDependencyFailureProbe(error) }
              : {}),
          },
          () => {},
        );
      else console.error(`Dependency preparation failed: ${code}`);
      process.exitCode = 1;
    });
  }
}
