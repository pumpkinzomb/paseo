import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { hash } from "./dev-update-store.mjs";
const exec = promisify(execFile);
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
};
const equal = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const pluginBefore =
  "npm --prefix ../../plugin-examples/markdown-panel install --ignore-scripts --no-audit --no-fund && tsgo -p tsconfig.examples.json --noEmit";

const reviewedDesktopEntryRevision = "72f79c0eec001bd9d60f1f400b765e6439e1245d";
async function verifyDesktopEntryProvenance(source) {
  await exec("git", ["merge-base", "--is-ancestor", reviewedDesktopEntryRevision, "HEAD"], {
    cwd: source,
  });
  const entry = "packages/desktop/src/entry.ts";
  const tracked = (await exec("git", ["show", `HEAD:${entry}`], { cwd: source })).stdout;
  const file = path.join(source, entry);
  const info = await fs.lstat(file);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    (await fs.realpath(file)) !== file ||
    (await fs.readFile(file, "utf8")) !== tracked
  )
    throw new Error("Desktop entry provenance changed");
  const status = (
    await exec("git", ["status", "--porcelain", "--", entry, "packages/desktop/package.json"], {
      cwd: source,
    })
  ).stdout;
  if (status) throw new Error("Desktop entry metadata must be committed and clean");
  return { revision: reviewedDesktopEntryRevision, entry, sha256: hash(tracked) };
}

async function desktopMetadataProof(originals, currents, source, fail) {
  const desktopFile = "packages/desktop/package.json";
  const oldDesktop = originals.get(desktopFile),
    nextDesktop = currents.get(desktopFile);
  if (oldDesktop?.main !== nextDesktop?.main) {
    if (
      oldDesktop?.name !== "@getpaseo/desktop" ||
      nextDesktop?.name !== "@getpaseo/desktop" ||
      oldDesktop.main !== "dist/main.js" ||
      nextDesktop.main !== "dist/entry.js" ||
      oldDesktop.scripts?.["build:main"] !== "tsc -p tsconfig.json" ||
      nextDesktop.scripts?.["build:main"] !== "tsc -p tsconfig.json"
    )
      fail();
    return verifyDesktopEntryProvenance(source);
  }
  return undefined;
}

// Keep old proofs stable: changing their anchors would invalidate receipts.
// The reviewed variants only add the packaged runtime, scratch and fence modules.
const reviewedPreparationBuilds = new Map([
  [
    "726c9468688322cec9624edaca27fd5f5e636584728a2d580160d1daf37f4fa0",
    "f8fcddfaa437a4b7b469c21b9586624603f9dc92",
  ],
  [
    "2037903bb8be71c7b3f4bf47a7fe4c779359c6773dc1b5935a51d3805124a808",
    "dd9380853e2b972202c0371ca68dbf387b453db2",
  ],
  [
    "0f929e9bc49b178dbb9a4c8501ff9151c8e8ae35db85816ed13cbfe23695a98a",
    "39e4931dd7a7ce3acb4038662459b935ce4ac625",
  ],
  [
    "8c0347539a3cc87d29c594e758241af1b94a72930ec3df306b72f9f4a064bee0",
    "84daaa5118806e1048c91f1b5c7c48712f4bac9d",
  ],
]);
const reviewedPreparationDonorRevision = "1a6db24c7203863635868ebfc8f4aad00a627ce5";
const reviewedPreparationDonorDigest =
  "d1674c1ef5f98cc423fc9b9e17069a078eeb6fc827fc3076114f3d855b6a6af5";
const preparationBuildBefore =
  "tsc -p tsconfig.scripts.json --incremental false && node -e \"const fs=require('node:fs'); fs.mkdirSync('dist/scripts',{recursive:true}); fs.copyFileSync('scripts/mcp-stdio-socket-bridge-cli.mjs','dist/scripts/mcp-stdio-socket-bridge-cli.mjs');\"";
const preparationBuildAfter =
  preparationBuildBefore + " && node scripts/build-managed-dependencies.mjs";
async function preparationBuildProof(
  originals,
  currents,
  source,
  donorRevision,
  donorDigest,
  fail,
) {
  const before = originals.get("packages/server/package.json");
  const after = currents.get("packages/server/package.json");
  if (before?.scripts?.["build:scripts"] === after?.scripts?.["build:scripts"]) return;
  if (
    !equal(
      {
        donorRevision,
        donorDigest,
        beforeName: before?.name,
        afterName: after?.name,
        beforeScript: before?.scripts?.["build:scripts"],
        afterScript: after?.scripts?.["build:scripts"],
      },
      {
        donorRevision: reviewedPreparationDonorRevision,
        donorDigest: reviewedPreparationDonorDigest,
        beforeName: "@getpaseo/server",
        afterName: "@getpaseo/server",
        beforeScript: preparationBuildBefore,
        afterScript: preparationBuildAfter,
      },
    )
  )
    fail();
  return verifyPreparationBuildFile(source, donorDigest);
}
async function verifyPreparationBuildFile(source, donorDigest) {
  const changed = () =>
    Object.assign(new Error("Managed preparation build provenance changed"), {
      code: "UNVERIFIED_PREPARATION_BUILD",
    });
  const entry = "packages/server/scripts/build-managed-dependencies.mjs";
  const file = path.join(source, entry);
  const info = await fs.lstat(file).catch(() => {
    throw changed();
  });
  const current = (
    await exec("git", ["show", `HEAD:${entry}`], { cwd: source }).catch(() => {
      throw changed();
    })
  ).stdout;
  const revision = reviewedPreparationBuilds.get(hash(current));
  if (!revision) throw changed();
  await exec("git", ["merge-base", "--is-ancestor", revision, "HEAD"], {
    cwd: source,
  }).catch(() => {
    throw changed();
  });
  const pinned = (await exec("git", ["show", `${revision}:${entry}`], { cwd: source })).stdout;
  const mode = (
    await exec("git", ["ls-tree", revision, "--", entry], { cwd: source })
  ).stdout.split(" ")[0];
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    (await fs.realpath(file)) !== file ||
    current !== pinned ||
    (await fs.readFile(file, "utf8")) !== pinned ||
    Boolean(info.mode & 0o111) !== (mode === "100755")
  )
    throw changed();
  if (
    (
      await exec("git", ["status", "--porcelain", "--", entry, "packages/server/package.json"], {
        cwd: source,
      })
    ).stdout
  )
    throw changed();
  return { revision, entry, sha256: hash(pinned), donorDigest };
}

function workspaceMembership(originals, currents, fail) {
  const donorRoot = originals.get("package.json"),
    currentRoot = currents.get("package.json");
  if (!Array.isArray(donorRoot.workspaces) || !equal(donorRoot.workspaces, currentRoot.workspaces))
    fail();
  const workspaceFiles = donorRoot.workspaces.map((workspace) => `${workspace}/package.json`);
  // This opt-in supports the repository's explicit workspace list only; never guess glob membership.
  if (workspaceFiles.some((file) => file.includes("*"))) fail();
  return workspaceFiles;
}

/** Explicit metadata-only proof. The sealed dependency payload is never rewritten/resealed. */
export async function proveDependencyMetadataEquivalence({
  source,
  donorRevision,
  donorDigest,
  expected,
  actual,
}) {
  const fail = () => {
    throw new Error("Dependency metadata equivalence rejected; installation inputs differ");
  };
  if (!equal(Object.keys(expected).sort(), Object.keys(actual).sort())) fail();
  const originals = new Map(),
    currents = new Map();
  for (const name of Object.keys(expected)) {
    if (expected[name].executable !== actual[name].executable) fail();
    const before = (
      await exec("git", ["show", `${donorRevision}:${name}`], {
        cwd: source,
        maxBuffer: 20 * 1024 ** 2,
      })
    ).stdout;
    if (hash(before) !== expected[name].sha256) fail();
    if (name.endsWith("package.json") || name.endsWith("package-lock.json")) {
      originals.set(name, JSON.parse(before));
      currents.set(name, JSON.parse(await fs.readFile(path.join(source, name), "utf8")));
    } else if (expected[name].sha256 !== actual[name].sha256) fail();
  }
  const workspaceFiles = workspaceMembership(originals, currents, fail);
  const ownFiles = ["package.json", ...workspaceFiles];
  const own = new Map();
  for (const file of ownFiles) {
    const old = originals.get(file),
      next = currents.get(file);
    if (
      !old?.name ||
      old.name !== next?.name ||
      own.has(old.name) ||
      typeof next.version !== "string" ||
      !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(next.version)
    )
      fail();
    own.set(old.name, { before: old.version, after: next.version });
  }
  const desktopFile = "packages/desktop/package.json";
  const desktopEntry = await desktopMetadataProof(originals, currents, source, fail);
  const preparationBuild = await preparationBuildProof(
    originals,
    currents,
    source,
    donorRevision,
    donorDigest,
    fail,
  );
  const deltas = [];
  function replace(object, key, value, file, field) {
    if (object[key] !== value) {
      deltas.push({ file, field, before: object[key], after: value });
      object[key] = value;
    }
  }
  function pins(object, file, prefix = "") {
    for (const section of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      for (const [name, versions] of own) {
        if (object[section]?.[name] === versions.before)
          replace(object[section], name, versions.after, file, `${prefix}${section}.${name}`);
      }
    }
  }
  function normalizeWorkspaceFile(before, after, file) {
    replace(before, "version", after.version, file, "version");
    pins(before, file);
    if (file === "packages/server/package.json" && preparationBuild)
      replace(
        before.scripts,
        "build:scripts",
        preparationBuildAfter,
        file,
        "scripts.build:scripts (reviewed native preparation packaging)",
      );
    if (file === desktopFile && desktopEntry)
      replace(before, "main", "dist/entry.js", file, "main (reviewed compiled desktop entry)");
    if (
      file === "packages/plugin/package.json" &&
      before.scripts?.["typecheck:examples"] === pluginBefore &&
      after.scripts?.["typecheck:examples"] === "tsgo -p tsconfig.examples.json --noEmit"
    )
      replace(
        before.scripts,
        "typecheck:examples",
        after.scripts["typecheck:examples"],
        file,
        "scripts.typecheck:examples (reviewed installer removal)",
      );
  }
  function normalizeFile(file) {
    if (expected[file].sha256 === actual[file].sha256) return;
    const before = structuredClone(originals.get(file)),
      after = currents.get(file);
    if (!before || !after) fail();
    if (ownFiles.includes(file)) {
      normalizeWorkspaceFile(before, after, file);
    } else if (file.endsWith("package-lock.json")) {
      const manifestFile = file.replace("package-lock.json", "package.json");
      if (!ownFiles.includes(manifestFile)) fail();
      const version = currents.get(manifestFile).version;
      replace(before, "version", version, file, "version");
      for (const [key, record] of Object.entries(before.packages ?? {})) {
        // External/node_modules records, including local links, remain exact.
        if (key.split("/").includes("node_modules")) continue;
        const manifest = key ? `${key}/package.json` : manifestFile;
        if (!ownFiles.includes(manifest)) fail();
        replace(record, "version", currents.get(manifest).version, file, `packages.${key}.version`);
        pins(record, file, `packages.${key}.`);
      }
    } else fail();
    if (!equal(before, after)) fail();
  }
  for (const file of Object.keys(expected)) normalizeFile(file);
  const revision = (await exec("git", ["rev-parse", "HEAD"], { cwd: source })).stdout.trim();
  return {
    version: 1,
    donorRevision,
    revision,
    expected,
    actual,
    deltas,
    ...(desktopEntry ? { desktopEntry } : {}),
    ...(preparationBuild ? { preparationBuild } : {}),
  };
}
