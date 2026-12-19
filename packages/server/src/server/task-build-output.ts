import { lstat, readdir, realpath, readFile } from "node:fs/promises";
import { join } from "node:path";

const cargoTag = "Signature: 8a477f597d28d172789f06886806bc55";
const artifact = /^[\w.-]+-[0-9a-f]{16}(?:\.[\w.-]+)?\.(?:rlib|rmeta|o|d|dylib|so|a|wasm|bc)$/;
const incremental = /^incremental\/[\w-]+\/s-[\w-]+(?:\.lock|\/[\w.-]+\.(?:o|bin|rmeta|bc))$/;
const fingerprint =
  /^(?:dep-|output-)?(?:lib|bin|example|build-script-build|test-lib|test-bin|run-build-script-build)-[\w-]+(?:\.json)?$|^invoked\.timestamp$/;

function cargoFile(name: string) {
  if (["CACHEDIR.TAG", ".rustc_info.json", "wasm32-unknown-unknown/CACHEDIR.TAG"].includes(name))
    return true;
  const profile = /^(?:wasm32-unknown-unknown\/)?(?:debug|release)\/(.+)$/.exec(name)?.[1];
  if (!profile) return false;
  if (/^\.cargo-(?:artifact-|build-)?lock$/.test(profile) || incremental.test(profile)) return true;
  const output = /^(?:deps|build\/[\w.-]+\/[a-f0-9]{16}\/out)\/([^/]+)$/.exec(profile);
  if (output) return artifact.test(output[1]);
  const stamp =
    /^(?:\.fingerprint\/[\w.-]+-[0-9a-f]{16}|build\/[\w.-]+\/[0-9a-f]{16}\/fingerprint)\/([^/]+)$/.exec(
      profile,
    );
  return Boolean(stamp && fingerprint.test(stamp[1]));
}

// Never follow a link or treat an arbitrary target directory as a Cargo cache.
// Only allow hard links when every name of that inode is in the verified tree.
export async function cargoCache(
  root: string,
  name: string,
  tracked: (file: string) => Promise<string>,
  blocked?: (file: string) => void,
) {
  const manifest = await tracked(name.slice(0, -"target/".length) + "Cargo.toml").catch(() => "");
  if (!/^\s*\[(workspace|package)\]\s*$/m.test(manifest)) return false;
  const base = join(root, name.slice(0, -1));
  const device = (await lstat(root)).dev;
  const links = new Map<number, number>();
  const pending = [""];
  const files = new Set<string>();
  const unfamiliar: string[] = [];
  let count = 0,
    tag = false,
    lock = false;
  while (pending.length) {
    const relative = pending.pop()!;
    const file = join(base, relative);
    const stat = await lstat(file);
    if (++count > 100000 || !safeEntry(stat, device)) return false;
    if (stat.isDirectory()) {
      if ((await realpath(file)) !== file || relative.split("/").length > 9) return false;
      for (const part of await readdir(file)) pending.push(relative ? relative + "/" + part : part);
      continue;
    }
    if (!stat.isFile()) return false;
    files.add(relative);
    if (!cargoFile(relative)) unfamiliar.push(relative);
    if (stat.nlink > 1) links.set(stat.ino, (links.get(stat.ino) ?? stat.nlink) - 1);
    if (relative === "CACHEDIR.TAG" && stat.size <= 4096)
      tag = (await readFile(file, "utf8")).startsWith(cargoTag);
    if (relative.endsWith("/.cargo-lock") && stat.size === 0) lock = true;
  }
  if (!verifyMarkers(tag, lock, links, blocked)) return false;
  return validateCargoOutputs(base, files, unfamiliar, blocked);
}

function verifyMarkers(
  tag: boolean,
  lock: boolean,
  links: Map<number, number>,
  blocked?: (file: string) => void,
) {
  if (!tag) {
    blocked?.("CACHEDIR.TAG");
    return false;
  }
  if (!lock) {
    blocked?.(".cargo-lock");
    return false;
  }
  if ([...links.values()].some((n) => n !== 0)) {
    blocked?.("external hard link");
    return false;
  }
  return true;
}

function safeEntry(stat: import("node:fs").Stats, device: number) {
  return (
    stat.dev === device &&
    stat.uid === process.getuid?.() &&
    !(stat.mode & 0o022) &&
    !stat.isSymbolicLink()
  );
}

// New Cargo layouts keep each unit's outputs beside a fingerprint directory.
// A source-looking file also needs a compiler dependency record and matching build-script output root.
async function validateCargoOutputs(
  base: string,
  files: Set<string>,
  unknown: string[],
  blocked?: (file: string) => void,
) {
  const units = new Set<string>();
  const sources = new Set<string>();
  const depFiles: string[] = [];
  for (const f of files) {
    const unit =
      /^((?:wasm32-unknown-unknown\/)?(?:debug|release)\/build\/[\w.-]+\/[a-f0-9]{16})\/fingerprint\/(?:invoked\.timestamp|run-build-script-build-script-build)$/.exec(
        f,
      );
    if (unit) units.add(unit[1]);
    if (f.endsWith(".d") && f.includes("/out/")) depFiles.push(f);
  }
  for (const f of unknown) {
    if (!modernCargoFile(f, files, units, sources)) {
      blocked?.(f);
      return false;
    }
  }
  if (!sources.size) return true;
  return verifyGeneratedSources(base, files, sources, depFiles, blocked);
}
async function verifyGeneratedSources(
  base: string,
  files: Set<string>,
  sources: Set<string>,
  depFiles: string[],
  blocked?: (file: string) => void,
) {
  let budget = 16 * 1024 * 1024;
  for (const src of sources) {
    const marker = src.slice(0, src.lastIndexOf("/out/")) + "/run/root-output";
    if (!files.has(marker) || (await lstat(join(base, marker))).size > 4096) {
      blocked?.(src);
      return false;
    }
    const output = (await readFile(join(base, marker), "utf8")).trim();
    if (output !== join(base, src.slice(0, src.lastIndexOf("/")))) {
      blocked?.(src);
      return false;
    }
  }
  const generated = new Set(sources);
  for (const dep of depFiles) {
    const path = join(base, dep);
    budget -= (await lstat(path)).size;
    if (budget < 0) break;
    const tokens = (await readFile(path, "utf8")).split(/\s+/);
    for (const token of tokens) {
      const index = token.lastIndexOf("/target/");
      if (index !== -1) sources.delete(token.slice(index + 8));
      else if (token.startsWith("target/")) sources.delete(token.slice(7));
    }
    if (!sources.size) return true;
  }
  return confirmDuplicateOutputs(base, sources, generated, blocked);
}

function modernCargoFile(
  file: string,
  files: Set<string>,
  units: Set<string>,
  sources: Set<string>,
) {
  const match = /^(.+)\/(out|run)\/([\w.-]+)$/.exec(file);
  if (!match) {
    const example =
      /^((?:wasm32-unknown-unknown\/)?(?:debug|release))\/examples\/([\w-]+)(?:\.d)?$/.exec(file);
    if (example)
      return (
        files.has(example[1] + "/examples/" + example[2] + ".d") &&
        [...units].some(
          (unit) =>
            unit.startsWith(example[1] + "/build/") &&
            files.has(unit + "/fingerprint/example-" + example[2] + ".json"),
        )
      );
    const publicOutput =
      /^((?:wasm32-unknown-unknown\/)?(?:debug|release))\/(lib)?([\w-]+)(?:\.(?:d|wasm|rlib|dylib))?$/.exec(
        file,
      );
    if (!publicOutput) return false;
    const [, dir, , crate] = publicOutput;
    const stem = dir + "/" + file.slice(dir.length + 1).replace(/\.[^.]+$/, "");
    return (
      files.has(stem + ".d") &&
      [...units].some(
        (u) =>
          u.startsWith(dir + "/build/") &&
          u.split("/").at(-2)?.replaceAll("-", "_") === crate.replaceAll("-", "_"),
      )
    );
  }
  const [, unit, kind, f] = match;
  if (!units.has(unit)) return false;
  if (kind === "run") return ["stdout", "stderr", "root-output", "invoked.timestamp"].includes(f);
  if (/^[\w.-]+\.rcgu\.o$|^[a-f0-9]{16}-[\w.-]+\.o$|^lib[\w.-]+\.a$/.test(f)) return true;
  if (f === "flag_check" || f === "flag_check.c")
    return (
      files.has(unit + "/out/flag_check") &&
      files.has(unit + "/out/flag_check.c") &&
      files.has(unit + "/run/root-output")
    );
  if (/^[\w-]+\.rs$/.test(f)) {
    sources.add(file);
    return true;
  }
  if (f === "version.expr" && unit.split("/").at(-2) === "rustversion")
    return files.has(unit + "/run/root-output");
  const crate = unit.split("/").at(-2)!.replaceAll("-", "_");
  const stem = f.replace(/\.(?:d|wasm|rlib|dylib|rmeta)$/, "");
  const normalized = stem
    .replace(/^lib/, "")
    .replace(/-[0-9a-f]{16}$/, "")
    .replaceAll("-", "_");
  const example = files.has(unit + "/fingerprint/example-" + stem.replaceAll("_", "-") + ".json");
  return (
    (example || normalized === crate || stem === "build_script_build") &&
    (files.has(unit + "/out/" + stem + ".d") ||
      files.has(unit + "/out/" + stem.replace(/^lib/, "") + ".d"))
  );
}

// Cached units from older builds may have lost the .d file when Cargo rebuilt
// the crate. Only accept an identical copy of an independently verified output.
async function confirmDuplicateOutputs(
  base: string,
  sources: Set<string>,
  generated: Set<string>,
  blocked?: (file: string) => void,
) {
  const key = (file: string) => file.replace(/\/[a-f0-9]{16}\/out\//, "/out/");
  const verified = new Map<string, string>();
  for (const file of generated) if (!sources.has(file)) verified.set(key(file), file);
  let budget = 16 * 1024 * 1024;
  for (const file of sources) {
    const other = verified.get(key(file));
    const size = (await lstat(join(base, file))).size;
    budget -= size;
    if (
      !other ||
      budget < 0 ||
      (await lstat(join(base, other))).size !== size ||
      !(await readFile(join(base, file))).equals(await readFile(join(base, other)))
    ) {
      blocked?.(file);
      return false;
    }
  }
  return true;
}
