import { proveDependencyMetadataEquivalence } from "./dependency-metadata-equivalence.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { hash, hashFile, mapVerification, inside, verifyRelease } from "./dev-update-store.mjs";

const exec = promisify(execFile);
const dependencyPath = (name) => /(^|\/)node_modules\//.test(name);
const cachePath = (name) => /(^|\/)node_modules\/\.(cache|vite)\//.test(name);
export function isDependencyInput(name) {
  if (dependencyPath(name)) return false;
  return (
    /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|\.npmrc|\.yarnrc(?:\.yml)?)$/.test(
      name,
    ) ||
    /(^|\/)patches(?:-pnpm)?\//.test(name) ||
    /(^|\/)(?:\.?lefthook(?:-local)?\.(?:yml|yaml|json|toml))$/.test(name) ||
    name.startsWith(".lefthook/") ||
    name === "scripts/postinstall-patches.mjs" ||
    name === "packages/cli/bin/paseo" ||
    name === "packages/react-native-enriched-markdown/postinstall.mjs"
  );
}
function safeRelative(name) {
  if (
    path.isAbsolute(name) ||
    name.includes("\\") ||
    name.split("/").some((p) => !p || p === "." || p === "..")
  )
    throw new Error("Unsafe dependency path");
  return name;
}
export async function assertEmptyDependencies(root) {
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if ([".git", ".lab"].includes(entry.name)) continue;
    const file = path.join(root, entry.name);
    if (entry.name === "node_modules") {
      if (!entry.isDirectory() || (await fs.readdir(file)).length)
        throw new Error(
          "Existing dependencies need review; no installation or overwrite was attempted",
        );
    } else if (entry.isDirectory()) await assertEmptyDependencies(file);
  }
}

export async function dependencyInputs(source) {
  const files = (
    await exec("git", ["ls-files", "-z"], {
      cwd: source,
      maxBuffer: 20 * 1024 ** 2,
    })
  ).stdout
    .split("\0")
    .filter(Boolean);
  const result = {};
  for (const name of files.filter(isDependencyInput).sort()) {
    const info = await fs.lstat(path.join(source, safeRelative(name)));
    if (!info.isFile()) throw new Error(`Dependency input is not a regular file: ${name}`);
    result[name] = {
      sha256: hash(await fs.readFile(path.join(source, name))),
      executable: Boolean(info.mode & 0o111),
    };
  }
  if (!result["package.json"]) throw new Error("Tracked package.json is required");
  const rootManifest = JSON.parse(await fs.readFile(path.join(source, "package.json"), "utf8"));
  const usesPnpm = /^pnpm@\d+\.\d+\.\d+$/.test(rootManifest.packageManager ?? "");
  if (usesPnpm) {
    if (!result["pnpm-lock.yaml"] || !result["pnpm-workspace.yaml"] || result["package-lock.json"])
      throw new Error(
        "Pinned pnpm requires tracked workspace and lock files without a competing npm root lock",
      );
  } else if (
    !result["package-lock.json"] ||
    result["pnpm-lock.yaml"] ||
    result["pnpm-workspace.yaml"]
  ) {
    throw new Error("Frozen npm inputs require package-lock.json and no competing pnpm graph");
  }
  // Recognize only named, reviewed lifecycle hooks. The offline donor does
  // not run them; hashing the tracked script prevents reusing changed inputs.
  for (const name of files.filter(
    (file) => !dependencyPath(file) && /(^|\/)package\.json$/.test(file),
  )) {
    const pkg = JSON.parse(await fs.readFile(path.join(source, name), "utf8"));
    for (const hook of [
      "preinstall",
      "install",
      "postinstall",
      "prepublish",
      "preprepare",
      "prepare",
      "postprepare",
    ])
      if (
        pkg.scripts?.[hook] &&
        !(
          name === "package.json" &&
          ((hook === "postinstall" &&
            pkg.scripts[hook] === "node scripts/postinstall-patches.mjs") ||
            (hook === "prepare" && pkg.scripts[hook] === "lefthook install --force"))
        ) &&
        !(
          name === "packages/react-native-enriched-markdown/package.json" &&
          hook === "postinstall" &&
          pkg.scripts[hook] === "node postinstall.mjs" &&
          result["packages/react-native-enriched-markdown/postinstall.mjs"]
        )
      )
        throw Object.assign(new Error(`Unreviewed dependency lifecycle hook: ${name} ${hook}`), {
          code: "UNREVIEWED_INSTALL_HOOK",
        });
  }
  return result;
}
export async function assertDiskReserve(root, minFreeBytes, extraBytes = 0) {
  if (!Number.isFinite(minFreeBytes) || minFreeBytes < 0)
    throw new Error("Invalid staging disk reserve");
  const stats = await fs.statfs(root);
  if (stats.bavail * stats.bsize < minFreeBytes + extraBytes)
    throw new Error("Insufficient dependency clone disk reserve");
}
async function ensureParents(root, relative, signal) {
  const parts = relative.split("/").slice(0, -1);
  let directory = root;
  for (const name of parts) {
    signal?.throwIfAborted();
    directory = path.join(directory, name);
    try {
      await fs.mkdir(directory);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if (!(await fs.lstat(directory)).isDirectory() || (await fs.realpath(directory)) !== directory)
      throw new Error("Dependency destination traverses an alias");
  }
}
// Node's FICLONE_FORCE is ENOSYS on some macOS Node versions. clonefile(2)
// is the same strict CoW primitive; there is deliberately no full-copy fallback.
const macClone = String.raw`
import ctypes, errno, json, os, sys
if os.environ.get("PASEO_NATIVE_DEPENDENCY_FENCE") == "1": os.fstat(3)
plan=json.loads(sys.stdin.read())
lib=ctypes.CDLL(None,use_errno=True)
clone=lib.clonefile
clone.argtypes=[ctypes.c_char_p,ctypes.c_char_p,ctypes.c_int]
clone.restype=ctypes.c_int
for i,p in enumerate(plan['files']):
 if i % 256 == 0:
  s=os.statvfs(plan['destination'])
  if s.f_bavail*s.f_frsize < plan['reserve']: raise RuntimeError('Dependency clone reserve exhausted')
 if clone(os.fsencode(p[0]),os.fsencode(p[1]),0)!=0:
  n=ctypes.get_errno()
  if n in (errno.EPERM,errno.EACCES):
   sys.stderr.write('PASEO_NATIVE_DEPENDENCY_PERMISSION\n')
   sys.exit(77)
  raise OSError(n,os.strerror(n),p[1])
 a=os.stat(p[0]); b=os.stat(p[1])
 if (a.st_dev,a.st_ino)==(b.st_dev,b.st_ino) or b.st_nlink!=1: raise RuntimeError('Dependency clone is not independent')
`;
export async function runNativeClone(
  plan,
  { spawnProcess = spawn, signal, onWriter, termGraceMs = 1000, writerFenceFd } = {},
) {
  signal?.throwIfAborted();
  if (onWriter) await onWriter("starting");
  return new Promise((resolve, reject) => {
    const child = spawnProcess("/usr/bin/python3", ["-I", "-c", macClone], {
      ...(writerFenceFd === undefined
        ? {}
        : { env: { ...process.env, PASEO_NATIVE_DEPENDENCY_FENCE: "1" } }),
      stdio: ["pipe", "ignore", "pipe", ...(writerFenceFd === undefined ? [] : [writerFenceFd])],
    });
    let stderr = "",
      failure,
      escalation,
      unknown;
    const abort = () => {
      failure ??= signal.reason ?? new Error("Dependency preparation canceled");
      child.kill("SIGTERM");
      escalation = setTimeout(() => {
        child.kill("SIGKILL");
        unknown = setTimeout(() => {
          void onWriter?.("blocked");
        }, termGraceMs);
      }, termGraceMs);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.stderr.on("data", (data) => {
      stderr = (stderr + data).slice(-4096);
    });
    // An input-pipe failure is not proof that the clone writer has exited.
    // Node emits close after spawn failure too; no cleanup may run before it.
    child.once("error", (error) => {
      failure ??= error;
    });
    child.stdin.on("error", (error) => {
      failure ??= error;
    });
    child.once("close", async (code) => {
      signal?.removeEventListener("abort", abort);
      clearTimeout(escalation);
      clearTimeout(unknown);
      await onWriter?.("closed");
      if (failure || code !== 0) {
        const error = new Error(
          `Strict native dependency clone failed: ${failure?.message ?? stderr}`,
        );
        if (!failure && code === 77 && stderr.trim() === "PASEO_NATIVE_DEPENDENCY_PERMISSION")
          error.code = "EACCES";
        else if (failure?.code === "EACCES" || failure?.code === "EPERM") error.code = failure.code;
        reject(error);
        return;
      }
      resolve();
    });
    child.stdin.end(JSON.stringify(plan));
  });
}
export async function cloneDependencyEntries(options) {
  for (const name of Object.keys(options.entries)) {
    if (!dependencyPath(name) || cachePath(name)) throw new Error("Non-dependency clone entry");
  }
  return cloneVerifiedReleaseEntries(options);
}

// Caller verifies the sealed manifest first. Clone every listed entry, including
// caches needed for exact renderer-only comparisons, with no copy fallback.
export async function cloneVerifiedReleaseEntries({
  source,
  destination,
  entries,
  minFreeBytes,
  signal,
  onWriter,
  writerFenceFd,
}) {
  signal?.throwIfAborted();
  source = await fs.realpath(source);
  if (
    (await fs.realpath(destination)) !== path.resolve(destination) ||
    source === destination ||
    inside(source, destination) ||
    inside(destination, source)
  )
    throw new Error("Dependency clone roots overlap or alias");
  const names = Object.keys(entries).sort();
  // Budget metadata, not the donor's full logical payload. CoW must succeed.
  await assertDiskReserve(destination, minFreeBytes, names.length * 8192);
  const files = [],
    links = [];
  for (const name of names) {
    signal?.throwIfAborted();
    safeRelative(name);
    await ensureParents(destination, name, signal);
    const target = path.join(destination, name);
    try {
      await fs.lstat(target);
      throw new Error(`Dependency destination exists: ${name}`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const entry = entries[name];
    if (entry.link !== undefined) {
      if (
        path.isAbsolute(entry.link) ||
        !inside(source, path.resolve(path.dirname(path.join(source, name)), entry.link))
      )
        throw new Error("Dependency link escapes donor");
      links.push([entry.link, target]);
    } else files.push([path.join(source, name), target]);
  }
  if (process.platform === "darwin") {
    await runNativeClone(
      { files, destination, reserve: minFreeBytes },
      { signal, onWriter, writerFenceFd },
    );
  } else {
    for (let i = 0; i < files.length; i++) {
      signal?.throwIfAborted();
      if (i % 256 === 0) await assertDiskReserve(destination, minFreeBytes);
      await fs.copyFile(
        files[i][0],
        files[i][1],
        constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL,
      );
    }
  }
  signal?.throwIfAborted();
  for (const [link, target] of links) await fs.symlink(link, target);
  await verifyDependencyEntries(destination, entries, source);
}
export async function verifyDependencyEntries(root, entries, donorRoot) {
  return inspectDependencyEntries(root, entries, donorRoot, true);
}
export async function verifyDependencyMetadata(root, entries) {
  return inspectDependencyEntries(root, entries, undefined, false);
}
// Use the final sealed release scan for payload comparison, not another byte scan.
export function assertDependencyManifest(expected, scanned) {
  for (const [name, entry] of Object.entries(expected)) {
    const actual = scanned[name];
    if (
      !actual ||
      (entry.link !== undefined
        ? actual.link !== entry.link
        : actual.sha256 !== entry.sha256 || actual.executable !== entry.executable)
    )
      throw new Error(`Dependency payload changed: ${name}`);
  }
}
async function inspectDependencyEntries(root, entries, donorRoot, verifyBytes) {
  await mapVerification(Object.entries(entries), async ([name, expected]) => {
    const file = path.join(root, safeRelative(name)),
      info = await fs.lstat(file);
    if (expected.link !== undefined) {
      if (!info.isSymbolicLink() || (await fs.readlink(file)) !== expected.link)
        throw new Error(`Dependency link changed: ${name}`);
    } else {
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        Boolean(info.mode & 0o111) !== expected.executable ||
        (verifyBytes && (await hashFile(file)) !== expected.sha256)
      )
        throw new Error(`Dependency payload changed: ${name}`);
      if (donorRoot) {
        const donor = await fs.lstat(path.join(donorRoot, name));
        if (donor.dev === info.dev && donor.ino === info.ino)
          throw new Error("Dependency files share an inode");
      }
    }
  });
}

async function donorInputEntries(source, verified) {
  // Manifest scans include generated dist/package.json files. Only tracked source
  // inputs of the donor commit describe the install that produced its payload.
  let donorTree;
  try {
    donorTree = (
      await exec("git", ["ls-tree", "-rz", "--name-only", verified.manifest.sourceRevision], {
        cwd: source,
        maxBuffer: 20 * 1024 ** 2,
      })
    ).stdout;
  } catch (error) {
    throw new Error(
      "Verified donor commit is unavailable in frozen source history; import that exact approved commit before staging",
      { cause: error },
    );
  }
  const donorFiles = donorTree.split("\0").filter(isDependencyInput);
  const expected = {};
  for (const name of donorFiles) {
    const entry = verified.manifest.entries[name];
    if (!entry?.sha256) throw new Error(`Donor dependency input missing: ${name}`);
    expected[name] = entry;
  }
  return expected;
}

export async function verifyExactDependencyTree(root, entries) {
  const names = new Set(Object.keys(entries));
  const directories = new Set(
    [...names].flatMap((name) => {
      const parts = name.split("/");
      return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
    }),
  );
  const roots = [
    ...new Set(
      [...names].map((name) =>
        name.slice(0, name.indexOf("node_modules/") + "node_modules".length),
      ),
    ),
  ];
  async function walk(relative) {
    const file = path.join(root, relative);
    const info = await fs.lstat(file);
    if (info.isDirectory()) {
      if (!directories.has(relative))
        throw new Error("Unexpected dependency directory: " + relative);
      if ((await fs.realpath(file)) !== file) throw new Error("Dependency tree traverses an alias");
      for (const name of await fs.readdir(file)) await walk(relative + "/" + name);
    } else if (!names.has(relative)) throw new Error("Unexpected dependency data: " + relative);
  }
  for (const relative of roots) await walk(relative);
}

export function selectDependencyEntries(manifest) {
  const entries = Object.fromEntries(
    Object.entries(manifest.entries).filter(([name]) => dependencyPath(name) && !cachePath(name)),
  );
  if (!Object.keys(entries).length) throw new Error("Verified donor has no dependency artifacts");
  return entries;
}

// Revalidate a successful preparation transaction without cloning or adopting a tree.
export async function verifyPreparedDependencyReceipt(source, releases, donor, receipt) {
  const verified = await verifyRelease(releases, donor.id, donor.digest);
  const actual = await dependencyInputs(source);
  const expected = await donorInputEntries(source, verified);
  const canonical = (value) =>
    JSON.stringify(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key]]),
    );
  if (canonical(actual) !== canonical(receipt.inputs))
    throw new Error("Preparation retry inputs changed");
  if (canonical(actual) !== canonical(expected)) {
    if (!receipt.metadataEquivalence || actual["pnpm-lock.yaml"])
      throw new Error("Dependency donor inputs changed");
    await proveDependencyMetadataEquivalence({
      source,
      donorRevision: verified.manifest.sourceRevision,
      donorDigest: donor.digest,
      expected,
      actual,
    });
  }
  const entries = selectDependencyEntries(verified.manifest);
  if (canonical(entries) !== canonical(receipt.entries))
    throw new Error("Preparation donor entries changed");
  await verifyExactDependencyTree(source, entries);
  await verifyDependencyEntries(source, entries, verified.root);
}

export async function prepareDependencies({
  source,
  releases,
  donor,
  allowInstall = false,
  metadataEquivalentDependencies = false,
  minFreeBytes = 8 * 1024 ** 3,
  verify = verifyRelease,
  clone = cloneDependencyEntries,
  signal = new AbortController().signal,
  onWriter,
  beforeClone = () => {},
}) {
  signal.throwIfAborted();
  if (!donor) {
    if (!allowInstall)
      throw new Error(
        "Provide --dependency-release and --dependency-digest, or explicitly --install-dependencies for a necessary clean install",
      );
    await assertDiskReserve(source, minFreeBytes);
    return { mode: "install" };
  }
  const verified = await verify(releases, donor.id, donor.digest);
  let actual;
  try {
    actual = await dependencyInputs(source);
  } catch (error) {
    if (!allowInstall || error.code !== "UNREVIEWED_INSTALL_HOOK") throw error;
    await assertDiskReserve(source, minFreeBytes);
    return { mode: "install", reason: "dependency-lifecycle-changed" };
  }
  const expected = await donorInputEntries(source, verified);
  const canonical = (value) =>
    JSON.stringify(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key]]),
    );
  let metadataEquivalence;
  if (
    canonical(actual) !== canonical(expected) &&
    metadataEquivalentDependencies &&
    !actual["pnpm-lock.yaml"]
  ) {
    metadataEquivalence = await proveDependencyMetadataEquivalence({
      source,
      donorRevision: verified.manifest.sourceRevision,
      donorDigest: donor.digest,
      expected,
      actual,
    });
  }
  if (canonical(actual) !== canonical(expected) && !metadataEquivalence) {
    if (!allowInstall)
      throw new Error("Dependency inputs changed; explicitly allow a necessary clean install");
    await assertDiskReserve(source, minFreeBytes);
    return { mode: "install", reason: "dependency-inputs-changed" };
  }
  const entries = selectDependencyEntries(verified.manifest);
  if (canonical(await dependencyInputs(source)) !== canonical(actual))
    throw new Error("Dependency inputs changed during metadata verification");
  const result = {
    mode: "reuse",
    metadataEquivalence,
    donor: { id: donor.id, digest: donor.digest },
    entries,
  };
  await beforeClone(result, actual);
  try {
    await clone({
      source: verified.root,
      destination: source,
      entries,
      minFreeBytes,
      signal,
      onWriter,
    });
    signal.throwIfAborted();
    await assertDiskReserve(source, minFreeBytes);
  } catch (error) {
    // No installer/build/test command has run. Only this exact private clone
    // attempt may be offered to managed cleanup; never a failed build tree.
    error.dependencyClone = {
      donor: { releases, id: donor.id, digest: donor.digest },
      dependencyRoots: [
        ...new Set(
          Object.keys(entries).map((name) =>
            name.slice(0, name.indexOf("node_modules/") + "node_modules".length),
          ),
        ),
      ],
    };
    throw error;
  }
  return result;
}
