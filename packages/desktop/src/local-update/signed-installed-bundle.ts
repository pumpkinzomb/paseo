import { constants, type Stats } from "node:fs";
import { promises as physicalFs } from "original-fs";
import { z } from "zod";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { INSTALLED_MAINTENANCE_TRUST } from "@getpaseo/server/daemon-control";
import type { MaintenanceBundle } from "./installed-maintenance.js";
import {
  readLocalUpdatePredecessor,
  type LocalUpdatePreparation,
} from "./local-update-preparation.js";

import { physicalAsarMetadataBytes } from "./physical-asar-metadata.js";
import {
  createRendererUpdateEvidence,
  type RendererUpdateEvidence,
} from "./renderer-update-compatibility.js";

const exec = promisify(execFile);
// Bundle trust checks operate on physical files; metadata reads below stay ASAR-aware.
const { lstat, open, readdir, readlink, realpath } = physicalFs;
const machO = new Set([
  "feedface",
  "feedfacf",
  "cefaedfe",
  "cffaedfe",
  "cafebabe",
  "bebafeca",
  "cafebabf",
  "bfbafeca",
]);

export async function hashPhysicalBundleFile(file: string, before: Stats) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  const hash = createHash("sha256"),
    header = Buffer.alloc(4);
  try {
    await handle.read(header, 0, 4, 0);
    for await (const chunk of handle.createReadStream({ start: 0, autoClose: false }))
      hash.update(chunk);
    const after = await handle.stat();
    if (
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs
    )
      throw Error("Signed bundle changed during hashing");
  } finally {
    await handle.close();
  }
  return { content: hash.digest("hex"), header };
}

const physicalPackageSchema = z.object({
  version: z.string().min(1).max(128),
  paseoDistribution: z.object({
    sourceRevision: z.string().regex(/^[a-f0-9]{40}$/),
    updatePolicy: z.literal("local-only"),
    preparation: z.unknown().optional(),
  }),
});
/** Electron caches ASAR handles by path across rename. Trust metadata must come
 * from the same physical descriptor as its independently checked archive hash. */
export async function readPhysicalAsarPackage(file: string, expectedHash: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1) throw Error("Untrusted physical ASAR");
    const bytes = await physicalAsarMetadataBytes(handle, before.size);
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ start: 0, autoClose: false }))
      hash.update(chunk);
    const after = await handle.stat();
    const named = await lstat(file);
    if (
      named.dev !== after.dev ||
      named.ino !== after.ino ||
      hash.digest("hex") !== expectedHash ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs
    )
      throw Error("Physical ASAR changed during metadata verification");
    return physicalPackageSchema.parse(JSON.parse(bytes.toString("utf8")));
  } finally {
    await handle.close();
  }
}

/** Fixed local-only signing policy. No ad-hoc code, external symlinks or shared
 * inode payloads. Every nested Mach-O has the same pinned Developer ID team. */
export async function verifySignedInstalledBundle(
  bundle: string,
  teamId: string,
): Promise<MaintenanceBundle> {
  return (await inspectSignedInstalledBundle(bundle, teamId)).bundle;
}

/** Read preparation provenance without expanding the installed-maintenance descriptor. */
const signedCodeRequirement = `=anchor apple generic and certificate leaf[subject.OU] = "${INSTALLED_MAINTENANCE_TRUST.teamId}" and certificate leaf[subject.CN] = "${INSTALLED_MAINTENANCE_TRUST.authority}"`;
const requirement = `${signedCodeRequirement} and identifier "${INSTALLED_MAINTENANCE_TRUST.bundleId}"`;

async function assertSignedBundleRoot(bundle: string, teamId: string, systemBase = false) {
  if (process.platform !== "darwin" || teamId !== INSTALLED_MAINTENANCE_TRUST.teamId)
    throw Error("Signed macOS bundle required");
  const root = await lstat(bundle);
  const allowedRootOwner =
    systemBase && bundle === "/Applications/Neko Agent.app" && root.uid === 0;
  if (
    !root.isDirectory() ||
    root.isSymbolicLink() ||
    (!allowedRootOwner && root.uid !== process.getuid!()) ||
    root.mode & 0o022 ||
    (await realpath(bundle)) !== bundle
  )
    throw Error("Untrusted signed bundle root");
  return root;
}

/** Verify the running bundle's identity before it can claim the local UI socket.
 * The full sealed-tree verifier still runs before an offer can be selected.
 */
export async function verifyInstalledRendererBase(bundle: string, teamId: string) {
  await assertSignedBundleRoot(bundle, teamId, true);
  await exec("/usr/bin/codesign", ["--verify", "--strict", "-R", requirement, bundle], {
    timeout: 15000,
    maxBuffer: 16384,
  });
}

export async function inspectSignedInstalledBundle(
  bundle: string,
  teamId: string,
  {
    allowRendererArtifact = false,
    rendererSystemBase = false,
  }: {
    allowRendererArtifact?: boolean;
    rendererSystemBase?: boolean;
  } = {},
): Promise<{
  bundle: MaintenanceBundle;
  preparation: LocalUpdatePreparation | null;
  rendererUpdateEvidence: RendererUpdateEvidence;
  rendererArtifactBase: string | null;
}> {
  // System ownership is opt-in for the read-only base only. Staged update
  // wrappers and full-maintenance bundles keep their original owner rules.
  const root = await assertSignedBundleRoot(
    bundle,
    teamId,
    rendererSystemBase && !allowRendererArtifact,
  );
  await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R", requirement, bundle], {
    timeout: 30000,
    maxBuffer: 16384,
  });
  const main = (
    await exec("/usr/bin/plutil", [
      "-extract",
      "CFBundleExecutable",
      "raw",
      "-o",
      "-",
      path.join(bundle, "Contents/Info.plist"),
    ])
  ).stdout.trim();
  if (main !== "Paseo" && main !== "Neko Agent") throw Error("Unexpected signed executable");
  const tree = createHash("sha256");
  const rendererEvidence = createRendererUpdateEvidence();
  let mainVerified = false,
    asarSha256: string | undefined;
  const rendererManifestPath = "Contents/Resources/neko-renderer-artifact-v1.json";
  let rendererArtifactBase: string | null = null;
  async function inspectFile(file: string, relative: string, before: Stats) {
    if (!before.isFile() || before.nlink !== 1 || before.uid !== root.uid || before.mode & 0o022)
      throw Error("Untrusted signed bundle payload");
    const { content, header } = await hashPhysicalBundleFile(file, before);
    tree.update(JSON.stringify(["file", content]));
    rendererEvidence.record({
      path: relative,
      mode: before.mode & 0o777,
      kind: "file",
      digest: content,
    });
    if (relative === "Contents/Resources/app.asar") asarSha256 = content;
    if (relative === rendererManifestPath) {
      if (!allowRendererArtifact) throw Error("Renderer artifact cannot replace installed app");
      if (before.size > 512) throw Error("Renderer artifact descriptor is too large");
      const descriptor = await physicalFs.readFile(file);
      if (createHash("sha256").update(descriptor).digest("hex") !== content)
        throw Error("Signed renderer descriptor changed");
      rendererArtifactBase = z
        .object({ schemaVersion: z.literal(1), baseRuntime: z.string().regex(/^[a-f0-9]{64}$/) })
        .strict()
        .parse(JSON.parse(descriptor.toString("utf8"))).baseRuntime;
    }
    if (machO.has(header.toString("hex"))) {
      await exec("/usr/bin/codesign", ["--verify", "--strict", "-R", signedCodeRequirement, file], {
        timeout: 20000,
        maxBuffer: 16384,
      });
      const result = await exec("/usr/bin/codesign", ["-d", "--verbose=4", file], {
        timeout: 20000,
        maxBuffer: 16384,
      });
      const listing = result.stdout + result.stderr;
      if (
        !listing.split("\n").includes(`TeamIdentifier=${teamId}`) ||
        !listing.split("\n").includes(`Authority=${INSTALLED_MAINTENANCE_TRUST.authority}`)
      )
        throw Error("Nested signature team changed");
      if (relative === "Contents/MacOS/" + main) {
        if (!/flags=0x[0-9a-f]+\([^\n]*runtime/.test(listing))
          throw Error("Installed main requires hardened runtime");
        mainVerified = true;
      }
    }
  }
  async function walk(directory: string): Promise<void> {
    const names = (await readdir(directory)).sort();
    for (const name of names) {
      const file = path.join(directory, name),
        relative = path.relative(bundle, file);
      const before = await lstat(file);
      tree.update(JSON.stringify([relative, before.mode & 0o777]));
      if (before.isSymbolicLink()) {
        const target = await readlink(file),
          resolved = await realpath(file);
        if (!resolved.startsWith(`${bundle}${path.sep}`))
          throw Error("Signed bundle symlink escapes");
        tree.update(JSON.stringify(["link", target]));
        rendererEvidence.record({
          path: relative,
          mode: before.mode & 0o777,
          kind: "link",
          target,
        });
      } else if (before.isDirectory()) {
        if (root.uid === 0 && rendererSystemBase && (before.uid !== 0 || before.mode & 0o022))
          throw Error("Untrusted system bundle directory");
        tree.update("directory");
        rendererEvidence.record({ path: relative, mode: before.mode & 0o777, kind: "directory" });
        await walk(file);
      } else {
        await inspectFile(file, relative, before);
      }
      const after = await lstat(file);
      if (after.dev !== before.dev || after.ino !== before.ino || after.mtimeMs !== before.mtimeMs)
        throw Error("Signed bundle inode changed");
    }
    if (
      JSON.stringify(await readdir(directory).then((entries) => entries.sort())) !==
      JSON.stringify(names)
    )
      throw Error("Signed bundle entries changed");
  }
  await walk(bundle);
  await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R", requirement, bundle], {
    timeout: 30000,
    maxBuffer: 16384,
  });
  const finalRoot = await lstat(bundle);
  if (
    finalRoot.dev !== root.dev ||
    finalRoot.ino !== root.ino ||
    finalRoot.mtimeMs !== root.mtimeMs
  )
    throw Error("Signed bundle root changed");
  if (!mainVerified || !asarSha256) throw Error("Signed bundle source/main absent");
  const pkg = await readPhysicalAsarPackage(
    path.join(bundle, "Contents/Resources/app.asar"),
    asarSha256,
  );
  const revision = pkg.paseoDistribution.sourceRevision;
  return {
    bundle: { revision, version: pkg.version, digest: tree.digest("hex"), asarSha256 },
    rendererUpdateEvidence: rendererEvidence.finish(),
    rendererArtifactBase,
    preparation: readLocalUpdatePredecessor(pkg.paseoDistribution.preparation, revision),
  };
}
