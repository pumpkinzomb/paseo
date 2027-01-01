// Release-operator callback only. No CLI, installed app, updater ZIP, or offer writes.
import fs from "node:fs/promises";
import { constants } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import {
  snapshotOwnedVerificationBundle,
  verificationSpool,
} from "./owned-verification-extract.mjs";

const id = ({ dev, ino }) => ({ dev: String(dev), ino: String(ino) });
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const tokenPattern = /^[a-f0-9]{32}$/;
const attemptPattern = /^attempt-[a-zA-Z0-9]{6}$/;
const digest = /^[a-f0-9]{64}$/;
const missing = (e) => e?.code === "ENOENT";
const stat = (file) =>
  fs.lstat(file, { bigint: true }).catch((e) => {
    if (missing(e)) return null;
    throw e;
  });
const ownerUid = BigInt(process.getuid());
const inside = (root, file) => {
  const rel = path.relative(root, file);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
};
async function dir(file, expected, strict = true) {
  const s = await stat(file);
  if (
    !s ||
    !s.isDirectory() ||
    s.uid !== ownerUid ||
    (s.mode & 0o022n) !== 0n ||
    (strict && (s.mode & 0o777n) !== 0o700n) ||
    (await fs.realpath(file)) !== file ||
    (expected && !equal(id(s), expected))
  )
    throw Error("Untrusted published scratch directory");
  return id(s);
}
async function record(file, optional = false) {
  const h = await fs
    .open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((e) => {
      if (missing(e) && optional) return null;
      throw e;
    });
  if (!h) return null;
  try {
    const s = await h.stat({ bigint: true }),
      mode = s.mode & 0o777n;
    if (
      !s.isFile() ||
      s.uid !== ownerUid ||
      mode !== 0o600n ||
      s.nlink !== 1n ||
      s.size > 4n * 1024n * 1024n ||
      (await fs.realpath(file)) !== file
    )
      throw Error("Untrusted published scratch record");
    const bytes = await h.readFile();
    const named = await stat(file);
    if (
      !named ||
      !equal(id(named), id(s)) ||
      s.mtimeNs !== named.mtimeNs ||
      s.ctimeNs !== named.ctimeNs ||
      s.size !== BigInt(bytes.length)
    )
      throw Error("Published scratch record changed");
    return { value: JSON.parse(bytes), digest: sha(bytes), identity: id(s) };
  } finally {
    await h.close();
  }
}
async function sync(file) {
  const h = await fs.open(file, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await h.sync();
  } finally {
    await h.close();
  }
}
async function put(file, value) {
  const parent = path.dirname(file),
    temporary = path.join(parent, ".release-journal-" + randomUUID());
  const h = await fs.open(temporary, "wx", 0o600);
  try {
    try {
      await h.writeFile(JSON.stringify(value));
      await h.sync();
    } finally {
      await h.close();
    }
    // Link, not rename-overwrite: unknown existing evidence is never replaced.
    await fs.link(temporary, file);
  } finally {
    await fs.unlink(temporary);
    await sync(parent);
  }
}
function safeSpec(spec) {
  const { producerRoot, verificationRoot, attemptId, artifact } = spec;
  if (
    !path.isAbsolute(producerRoot) ||
    !path.isAbsolute(verificationRoot) ||
    path.basename(verificationRoot) !== ".paseo-installed" ||
    !attemptPattern.test(attemptId) ||
    !tokenPattern.test(artifact?.token) ||
    !digest.test(artifact?.sha256)
  )
    throw Error("Expected exact published release scratch scope");
  const attempt = path.join(producerRoot, ".lab", "developer-id-attempts", attemptId);
  const entry = path.join(verificationRoot, verificationSpool, artifact.token);
  const extracted = path.join(entry, "extracted");
  return {
    attempt,
    entry,
    extracted,
    targets: [
      ["verification-app", path.join(extracted, "Neko Agent.app")],
      ["producer-app", path.join(attempt, "output", "mac-arm64", "Neko Agent.app")],
      ["producer-zip", path.join(attempt, "candidate.zip")],
    ],
  };
}
const quarantine = (file, role) => path.join(path.dirname(file), ".published-retire-" + role);

// Exact manifest supports the known *partial removal* state only. Metadata
// changes or newly added entries are not mistaken for progress.
async function tree(file, rootDev, beforeRemoval) {
  const result = [];
  async function walk(current, relative) {
    const s = await stat(current);
    if (!s || s.uid !== ownerUid || String(s.dev) !== rootDev || result.length >= 16384)
      throw Error("Foreign or oversized published scratch payload");
    const kind = s.isDirectory()
      ? "directory"
      : s.isFile()
        ? "file"
        : s.isSymbolicLink()
          ? "link"
          : null;
    if (!kind || (!s.isDirectory() && !s.isSymbolicLink() && s.nlink !== 1n))
      throw Error("Unsupported published scratch node");
    if (relative === "." && s.isSymbolicLink()) throw Error("Aliased published scratch root");
    const link = kind === "link" ? await fs.readlink(current) : undefined;
    if (
      link !== undefined &&
      (path.isAbsolute(link) || (beforeRemoval && !inside(file, await fs.realpath(current))))
    )
      throw Error("Published scratch link escapes");
    result.push({
      relative,
      kind,
      identity: id(s),
      mode: String(s.mode),
      ...(kind === "file" ? { size: String(s.size), mtime: String(s.mtimeNs) } : {}),
      ...(link === undefined ? {} : { link }),
    });
    if (kind === "directory") {
      for (const name of (await fs.readdir(current)).sort())
        await walk(path.join(current, name), relative === "." ? name : relative + "/" + name);
    }
  }
  await walk(file, ".");
  return result;
}

function assertSubset(observed, expected) {
  if (!Array.isArray(expected) || expected[0]?.relative !== ".")
    throw Error("Missing scratch manifest");
  const entries = new Map(expected.map((e) => [e.relative, e]));
  if (entries.size !== expected.length || !observed.every((e) => equal(entries.get(e.relative), e)))
    throw Error("Quarantined scratch contains a changed or unowned entry");
}
const sameArtifact = (a, b) =>
  a?.token === b.token &&
  a.candidateDigest === b.sha256 &&
  a.nextRevision === b.revision &&
  a.nextVersion === b.version;

async function packageRecords(spec, scope) {
  const paths = {
    proof: path.join(scope.attempt, "managed-release-proof.json"),
    extract: path.join(scope.entry, "owned-extract.json"),
  };
  const proof = await record(paths.proof),
    extract = await record(paths.extract);
  if (
    !sameArtifact(proof.value.artifact, spec.artifact) ||
    proof.value.id !== spec.attemptId ||
    proof.value.signed !== true ||
    proof.value.windowlessOriginal !== true ||
    proof.value.windowlessExtracted !== true ||
    proof.value.identicalPhysicalRecords < 2 ||
    proof.value.archive.sha256 !== spec.artifact.sha256 ||
    proof.value.archive.sha512 !== spec.artifact.sha512 ||
    proof.value.archive.bytes !== spec.artifact.bytes ||
    !sameArtifact(extract.value, spec.artifact) ||
    extract.value.kind !== "verification-extract" ||
    !extract.value.archiveParityVerified
  )
    throw Error("Published scratch receipts do not match this archive");
  return { proof, extract };
}

// Only this exact nested layout is allowed to retire the whole attempt.
export const attemptOwnsVerificationRoot = (attempt, root) =>
  root === path.join(attempt, ".paseo-installed");

const allowedAttemptRoot = new Set([
  ".",
  "producer-ownership.json",
  "managed-release-proof.json",
  "candidate.zip",
  "production",
  "tmp",
  "output",
  "builder.log",
  "signing-tmp",
  "original-smoke",
  "verified-extract",
  "extracted-smoke",
  ".paseo-installed",
]);

/** Read-only readiness probe before staging a newly scoped release. */
export async function inspectManagedAttemptRetirementReadiness(attempt) {
  const root = await dir(attempt);
  if (!attemptPattern.test(path.basename(attempt))) throw Error("Unknown managed attempt scope");
  const manifest = await tree(attempt, root.dev, true);
  if (manifest.some(({ relative }) => !allowedAttemptRoot.has(relative.split("/")[0])))
    throw Error("Unexpected top-level entry in owned release attempt");
  // Leave room for the exact review/offer/inode authority in the durable intent.
  if (Buffer.byteLength(JSON.stringify(manifest)) >= 3.9 * 1024 * 1024)
    throw Error("Unified scratch manifest too large to recover");
  return manifest;
}

async function verifyUnifiedProducer(spec, scope, parentId, ports) {
  const root = await dir(scope.attempt);
  const owned = await record(path.join(scope.attempt, "producer-ownership.json"));
  if (
    root.dev !== parentId.dev ||
    owned.value.schema !== 1 ||
    owned.value.root !== spec.producerRoot ||
    owned.value.id !== spec.attemptId ||
    owned.value.attempt !== scope.attempt ||
    !equal(owned.value.attemptIdentity, root) ||
    !equal(owned.value.storeIdentity, parentId) ||
    owned.value.binding?.approvalToken !== spec.artifact.token
  )
    throw Error("Whole retirement is not bound to the exact owned producer attempt");
  await ports.assertVerificationRoot?.();
  const verificationRoot = await dir(spec.verificationRoot);
  const entry = await dir(scope.entry);
  const nestedExtract = await dir(scope.extracted);
  const sources = await ports.verifyProducer();
  if (
    !equal(
      sources,
      scope.targets.map(([, file]) => file),
    )
  )
    throw Error("Whole-attempt verification selected unexpected files");
  const records = await packageRecords(spec, scope);
  const extracted = await snapshotOwnedVerificationBundle(sources[0]);
  if (
    verificationRoot.dev !== root.dev ||
    !equal(entry, records.extract.value.entryIdentity) ||
    !equal(nestedExtract, records.extract.value.extractedIdentity) ||
    !equal(extracted, records.proof.value.verifiedScratch) ||
    !equal(extracted.bundleIdentity, records.extract.value.bundleIdentity) ||
    extracted.treeDigest !== records.extract.value.treeDigest ||
    !equal(id(await stat(sources[2])), records.proof.value.archiveIdentity)
  )
    throw Error("Exact unified release proof changed");
  return { root, records };
}

async function removeUnifiedAttempt(attempt, detached, manifest, assertIntent, removal, ports) {
  const root = manifest[0].identity;
  const live = await stat(attempt),
    held = await stat(detached);
  if (live && held) throw Error("Ambiguous whole-attempt placement");
  if (live) {
    if (!equal(await tree(attempt, root.dev, true), manifest))
      throw Error("Whole attempt changed before retirement");
    await assertIntent();
    if (await ports.inUse(attempt)) return false;
    if (!equal(await tree(attempt, root.dev, true), manifest))
      throw Error("Whole-attempt quarantine preimage changed");
    await assertIntent();
    if (!equal(id(await stat(attempt)), root) || (await stat(detached)))
      throw Error("Whole-attempt quarantine preimage changed");
    await fs.rename(attempt, detached);
    await sync(path.dirname(attempt));
  }
  if (await stat(detached)) {
    assertSubset(await tree(detached, root.dev, false), manifest);
    await assertIntent();
    if (await ports.inUse(detached)) return false;
    assertSubset(await tree(detached, root.dev, false), manifest);
    await assertIntent();
    if (!equal(id(await stat(detached)), root) || (await stat(attempt)))
      throw Error("Whole-attempt quarantine changed before removal");
    await removal.mark();
    await assertIntent();
    if (!equal(id(await stat(detached)), root) || (await stat(attempt)))
      throw Error("Whole-attempt quarantine changed after removal intent");
    await (ports.remove ?? ((file) => fs.rm(file, { recursive: true })))(detached, true);
    await sync(path.dirname(attempt));
  }
  await assertIntent();
  if ((await stat(detached)) || (await stat(attempt)))
    throw Error("Whole-attempt removal did not complete");
  await removal.assert();
  return true;
}

async function confirmUnifiedTerminal(receipt, attempt, detached, published) {
  if (
    receipt.schemaVersion !== 1 ||
    receipt.kind !== "published-scratch-retirement" ||
    !equal(receipt.deploymentIdentity, published.deploymentIdentity) ||
    !equal(receipt.archiveIdentity, published.archiveIdentity) ||
    !digest.test(receipt.journalDigest) ||
    !equal(receipt.artifact, published.artifact) ||
    !equal(receipt.reference, published.reference) ||
    receipt.publicationDigest !== published.review ||
    (await stat(attempt)) ||
    (await stat(detached))
  )
    throw Error("Terminal unified scratch proof does not match absent attempt");
}

async function createUnifiedRetirementPlan({
  spec,
  scope,
  ports,
  anchors,
  detached,
  intent,
  assertBase,
}) {
  const { parentId } = anchors;
  if (await stat(detached)) throw Error("Unowned whole-attempt quarantine exists");
  const { root, records } = await verifyUnifiedProducer(spec, scope, parentId, ports);
  const manifest = await inspectManagedAttemptRetirementReadiness(scope.attempt);
  if (!equal(manifest[0]?.identity, root)) throw Error("Managed attempt changed during inventory");
  const value = {
    anchors,
    root,
    manifest,
    producerProofDigest: records.proof.digest,
    extractOwnerDigest: records.extract.digest,
  };
  if (Buffer.byteLength(JSON.stringify(value)) >= 4 * 1024 * 1024)
    throw Error("Unified scratch manifest too large to recover");
  await assertBase();
  await put(intent, value);
  return record(intent);
}

async function retireUnifiedAttempt(spec, scope, published, ports) {
  const parent = path.dirname(scope.attempt);
  const parentId = await dir(parent);
  const detached = path.join(parent, ".retiring-" + spec.attemptId);
  const catalog = path.join(spec.deploymentRoot, "managed-release-retirement-intents-v1");
  try {
    await fs.mkdir(catalog, { mode: 0o700 });
    await sync(spec.deploymentRoot);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const catalogId = await dir(catalog);
  if (catalogId.dev !== published.deploymentIdentity.dev)
    throw Error("Unified scratch and durable updater must have distinct custody");
  const intent = path.join(catalog, spec.artifact.token + ".json");
  const removalProof = path.join(catalog, spec.artifact.token + ".quarantined.json");
  const witnessFile = path.join(
    spec.deploymentRoot,
    "published-scratch-retirements-v1",
    spec.artifact.token + ".json",
  );
  const anchors = {
    schemaVersion: 1,
    purpose: "retire-owned-release-attempt",
    attempt: scope.attempt,
    parentId,
    publication: published,
  };
  let planned = await record(intent, true);
  const assertBase = async () => {
    if (!equal(await ports.assertPublished(), published))
      throw Error("Canonical offer changed during whole-attempt retirement");
    await dir(parent, parentId);
    await dir(catalog, catalogId);
  };
  const final = await record(witnessFile, true);
  if (final) {
    await confirmUnifiedTerminal(final.value, scope.attempt, detached, published);
    await assertBase();
    if (
      planned &&
      (!equal(planned.value.anchors, anchors) || planned.digest !== final.value.journalDigest)
    )
      throw Error("Terminal unified attempt conflicts with its pending intent");
    const removed = await record(removalProof, true);
    if (removed) {
      if (
        !equal(removed.value, {
          schemaVersion: 1,
          kind: "unified-attempt-quarantined",
          intentDigest: final.value.journalDigest,
        })
      )
        throw Error("Terminal unified attempt conflicts with its quarantine proof");
      await fs.unlink(removalProof);
    }
    if (planned) await fs.unlink(intent);
    await sync(catalog);
    return { state: "published-scratch-retired", token: spec.artifact.token };
  }
  if (!planned)
    planned = await createUnifiedRetirementPlan({
      spec,
      scope,
      ports,
      anchors,
      detached,
      intent,
      assertBase,
    });
  const { root, manifest, producerProofDigest, extractOwnerDigest } = planned.value;
  if (
    !equal(planned.value.anchors, anchors) ||
    root.dev !== parentId.dev ||
    !equal(root, manifest?.[0]?.identity) ||
    !digest.test(producerProofDigest) ||
    !digest.test(extractOwnerDigest)
  )
    throw Error("Whole-attempt retirement intent changed");
  const assertIntent = async () => {
    await assertBase();
    if (!equal(await record(intent), planned))
      throw Error("Whole-attempt retirement intent changed");
  };
  const removalRecord = {
    schemaVersion: 1,
    kind: "unified-attempt-quarantined",
    intentDigest: planned.digest,
  };
  const assertRemoval = async () => {
    if (!equal((await record(removalProof, true))?.value, removalRecord))
      throw Error("Missing exact durable quarantine proof for whole attempt");
  };
  const removal = {
    assert: assertRemoval,
    mark: async () => {
      try {
        await put(removalProof, removalRecord);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      await assertRemoval();
    },
  };
  if (
    !(await removeUnifiedAttempt(scope.attempt, detached, manifest, assertIntent, removal, ports))
  )
    return { state: "retained-in-use" };
  const result = await ports.sealRetirement({
    schemaVersion: 1,
    kind: "published-scratch-retirement",
    artifact: published.artifact,
    deploymentIdentity: published.deploymentIdentity,
    archiveIdentity: published.archiveIdentity,
    reference: published.reference,
    publicationDigest: published.review,
    producerProofDigest,
    extractOwnerDigest,
    journalDigest: planned.digest,
  });
  await assertIntent();
  await assertRemoval();
  await fs.unlink(removalProof);
  await fs.unlink(intent);
  await sync(catalog);
  return result;
}

/** Caller is the checked native release operator. withLease holds the producer
 * writer and the official archive read lease; assertPublished revalidates exact
 * committed/released canonical readback, not presence or caller assertions. */
export async function retirePublishedReleaseScratch(spec, ports) {
  const scope = safeSpec(spec);
  return ports.withLease(async () => {
    const published = await ports.assertPublished();
    if (
      !equal(published.artifact, spec.artifact) ||
      !digest.test(published.review) ||
      !digest.test(published.reference?.sha256) ||
      !published.archiveIdentity ||
      !published.deploymentIdentity ||
      published.canonicalPath !==
        path.join(
          spec.deploymentRoot,
          "versions",
          spec.artifact.version,
          spec.artifact.build + "--" + spec.artifact.token,
          "candidate.zip",
        ) ||
      inside(scope.attempt, published.canonicalPath) ||
      inside(scope.extracted, published.canonicalPath)
    )
      throw Error("Not the exact canonically published release");
    if (attemptOwnsVerificationRoot(scope.attempt, spec.verificationRoot))
      return retireUnifiedAttempt(spec, scope, published, ports);
    const roots = {
      attempt: await dir(scope.attempt),
      verificationRoot: await dir(spec.verificationRoot),
      entry: await dir(scope.entry),
      extracted: await dir(scope.extracted),
      output: await dir(path.dirname(scope.targets[1][1]), undefined, false),
    };
    if (
      !equal(roots.entry.dev, roots.verificationRoot.dev) ||
      roots.extracted.dev !== roots.entry.dev ||
      roots.output.dev !== roots.attempt.dev
    )
      throw Error("Published scratch crosses a physical device");
    const records = await packageRecords(spec, scope);
    if (
      !equal(records.extract.value.entryIdentity, roots.entry) ||
      !equal(records.extract.value.extractedIdentity, roots.extracted)
    )
      throw Error("Published extract ancestry changed");
    const journal = path.join(scope.attempt, "published-scratch-retirement-v1.json");
    const anchors = {
      schemaVersion: 1,
      purpose: "retire-published-release-scratch",
      artifact: spec.artifact,
      publication: published,
      roots,
      proof: records.proof,
      extract: records.extract,
    };
    const assertCurrent = async () => {
      if (
        !equal(await ports.assertPublished(), published) ||
        !equal(await packageRecords(spec, scope), records)
      )
        throw Error("Published release/proof changed");
      await dir(scope.attempt, roots.attempt);
      await dir(spec.verificationRoot, roots.verificationRoot);
      await dir(scope.entry, roots.entry);
      await dir(scope.extracted, roots.extracted);
      await dir(path.dirname(scope.targets[1][1]), roots.output, false);
    };
    let planned = await record(journal, true);
    if (!planned) {
      const sources = await ports.verifyProducer(); // exact managed source, both signing checks and parity
      const expected = scope.targets.map(([, source]) => source);
      if (!equal(sources, expected))
        throw Error("Published producer proof selected unexpected paths");
      const extracted = await snapshotOwnedVerificationBundle(sources[0]);
      if (
        !equal(extracted.bundleIdentity, records.extract.value.bundleIdentity) ||
        extracted.treeDigest !== records.extract.value.treeDigest ||
        !equal(extracted, records.proof.value.verifiedScratch) ||
        !equal(id(await stat(sources[2])), records.proof.value.archiveIdentity)
      )
        throw Error("Published producer payload differs from enrolled proof");
      const manifests = [];
      for (const [role, source] of scope.targets) {
        if (await stat(quarantine(source, role)))
          throw Error("Unexpected published scratch quarantine");
        const file = await stat(source);
        if (!file || equal(id(file), published.archiveIdentity))
          throw Error("Scratch aliases retained archive");
        manifests.push(await tree(source, String(file.dev), true));
      }
      await assertCurrent();
      await put(journal, { anchors, manifests });
      planned = await record(journal);
    }
    if (
      !equal(planned.value.anchors, anchors) ||
      planned.value.manifests?.length !== scope.targets.length
    )
      throw Error("Published scratch journal changed");
    const assertJournal = async () => {
      await assertCurrent();
      if (!equal(await record(journal), planned)) throw Error("Published scratch journal changed");
    };
    for (const [index, [role, source]] of scope.targets.entries()) {
      const manifest = planned.value.manifests[index],
        root = manifest[0].identity;
      const detached = quarantine(source, role),
        live = await stat(source),
        held = await stat(detached);
      if (live && held) throw Error("Ambiguous published scratch placement");
      if (!live && !held) continue; // durably captured receipt; this path was already removed
      if (live) {
        if (await ports.inUse(role === "verification-app" ? source : scope.attempt))
          return { state: "retained-in-use" };
        if (!equal(await tree(source, root.dev, true), manifest))
          throw Error("Published scratch changed before quarantine");
        await assertJournal();
        if (await ports.inUse(role === "verification-app" ? source : scope.attempt))
          return { state: "retained-in-use" };
        if (!equal(id(await stat(source)), root) || (await stat(detached)))
          throw Error("Published scratch substitution before move");
        await fs.rename(source, detached);
        await sync(path.dirname(source));
      }
      // Force is never used. Unlinked descendants are the only admissible
      // interruption, and a reappearing source cannot be reclaimed.
      if (!equal(id(await stat(detached)), root)) throw Error("Published quarantine changed");
      assertSubset(await tree(detached, root.dev, false), manifest);
      await assertJournal();
      if (await ports.inUse(role === "verification-app" ? detached : scope.attempt))
        return { state: "retained-in-use" };
      if (!equal(id(await stat(detached)), root) || (await stat(source)))
        throw Error("Published quarantine substitution before removal");
      await (
        ports.remove ??
        ((file, isDirectory) => (isDirectory ? fs.rm(file, { recursive: true }) : fs.unlink(file)))
      )(detached, manifest[0].kind === "directory");
      await sync(path.dirname(detached));
      if (await stat(detached)) throw Error("Published scratch removal incomplete");
    }
    await assertJournal();
    for (const [role, source] of scope.targets)
      if ((await stat(source)) || (await stat(quarantine(source, role))))
        throw Error("Published scratch reappeared before retention proof");
    return ports.sealRetirement({
      schemaVersion: 1,
      kind: "published-scratch-retirement",
      artifact: published.artifact,
      deploymentIdentity: published.deploymentIdentity,
      archiveIdentity: published.archiveIdentity,
      reference: published.reference,
      publicationDigest: published.review,
      producerProofDigest: records.proof.digest,
      extractOwnerDigest: records.extract.digest,
      journalDigest: planned.digest,
    });
  });
}

// Called only with the same official lease that witnessed the scratch
// absence; replay may confirm identical bytes, never replace a prior receipt.
export async function sealPublishedReleaseScratchRetirement(deploymentRoot, witness) {
  if (
    !tokenPattern.test(witness.artifact?.token) ||
    (await fs.realpath(deploymentRoot)) !== deploymentRoot
  )
    throw Error("Invalid published scratch witness target");
  await dir(deploymentRoot, witness.deploymentIdentity);
  const catalog = path.join(deploymentRoot, "published-scratch-retirements-v1");
  try {
    await fs.mkdir(catalog, { mode: 0o700 });
    await sync(deploymentRoot);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  if ((await dir(catalog)).dev !== witness.deploymentIdentity.dev)
    throw Error("Published scratch witness crosses updater filesystem");
  const target = path.join(catalog, witness.artifact.token + ".json");
  try {
    await put(target, witness);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  if (!equal((await record(target)).value, witness))
    throw Error("Conflicting published scratch retirement witness");
  return { state: "published-scratch-retired", token: witness.artifact.token };
}
