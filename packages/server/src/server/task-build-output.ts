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
) {
  const manifest = await tracked(name.slice(0, -"target/".length) + "Cargo.toml").catch(() => "");
  if (!/^\s*\[(workspace|package)\]\s*$/m.test(manifest)) return false;
  const base = join(root, name.slice(0, -1));
  const device = (await lstat(root)).dev;
  const links = new Map<number, number>();
  const pending = [""];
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
    if (!stat.isFile() || !cargoFile(relative)) return false;
    if (stat.nlink > 1) links.set(stat.ino, (links.get(stat.ino) ?? stat.nlink) - 1);
    if (relative === "CACHEDIR.TAG" && stat.size <= 4096)
      tag = (await readFile(file, "utf8")).startsWith(cargoTag);
    if (relative.endsWith("/.cargo-lock") && stat.size === 0) lock = true;
  }
  return tag && lock && [...links.values()].every((n) => n === 0);
}

function safeEntry(stat: import("node:fs").Stats, device: number) {
  return (
    stat.dev === device &&
    stat.uid === process.getuid?.() &&
    !(stat.mode & 0o022) &&
    !stat.isSymbolicLink()
  );
}
