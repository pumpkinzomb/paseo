import { createHash } from "node:crypto";
import { lstat, readdir, realpath, open } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { brotliDecompress, gunzip } from "node:zlib";
import { promisify } from "node:util";

const asset = /^assets\/[\w.-]+-[\w-]{8}\.(?:js|css|woff2|wasm|bin|json)(?:\.map)?$/;
const brotli = promisify(brotliDecompress);
const gzip = promisify(gunzip);
const limit = 16 * 1024 * 1024;

async function outputFiles(base: string) {
  const files = new Set<string>();
  const pending = [""];
  let totalBytes = 0,
    entries = 0;
  while (pending.length) {
    const name = pending.pop()!;
    const file = join(base, name);
    const info = await lstat(file);
    if (
      ++entries > 4096 ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o022 ||
      info.isSymbolicLink()
    )
      return null;
    if (info.isDirectory()) {
      if ((await realpath(file)) !== file || name.split("/").length > 8) return null;
      for (const child of await readdir(file)) pending.push(name ? name + "/" + child : child);
    } else {
      totalBytes += info.size;
      if (!info.isFile() || info.nlink !== 1 || info.size > limit || totalBytes > 128 * 1024 * 1024)
        return null;
      files.add(name);
    }
  }
  return files;
}

async function bytes(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || (await realpath(file)) !== file)
      throw Error("Unsafe Vite output");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

function publicFiles(list: string, prefix: string) {
  const blobs = new Map<string, string>();
  for (const entry of list.split("\0")) {
    const match = /^100644 blob ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/.exec(entry);
    if (match?.[2].startsWith(prefix)) blobs.set(match[2].slice(prefix.length), match[1]);
  }
  return blobs;
}

async function verifyFile(
  base: string,
  name: string,
  files: Set<string>,
  blobs: Map<string, string>,
) {
  const plain = name.replace(/\.(br|gz)$/, "");
  if (plain !== name) {
    if (!files.has(plain)) return false;
    const expand = name.endsWith(".br") ? brotli : gzip;
    const decoded = await expand(await bytes(join(base, name)), { maxOutputLength: limit });
    return decoded.equals(await bytes(join(base, plain)));
  }
  const id = blobs.get(name);
  if (id) {
    const data = await bytes(join(base, name));
    return (
      createHash(id.length === 40 ? "sha1" : "sha256")
        .update("blob " + data.length + "\0")
        .update(data)
        .digest("hex") === id
    );
  }
  const binary = /^assets\/[\w-]+\/([a-f0-9]{64})\.bin$/.exec(name);
  if (binary)
    return (
      createHash("sha256")
        .update(await bytes(join(base, name)))
        .digest("hex") === binary[1]
    );
  return name === "index.html" || asset.test(name);
}

async function featureManifest(
  base: string,
  files: Set<string>,
  tracked: (file: string) => Promise<string>,
  project: string,
) {
  const config = await tracked(project + "vite.config.ts").catch(() => "");
  if (!/emitFile\(\{\s*type:\s*["']asset["'],\s*fileName:\s*["']features\.json["']/.test(config))
    return false;
  const features = JSON.parse((await bytes(join(base, "features.json"))).toString());
  const entries = Object.values(features) as { entry: string; files: string[] }[];
  return (
    entries.length > 0 &&
    entries.every(
      (item) =>
        Object.keys(item).length === 2 &&
        Array.isArray(item.files) &&
        item.files.includes(item.entry) &&
        item.files.every((f) => asset.test(f) && files.has(f)),
    )
  );
}

// Build provenance alone is insufficient. Public copies must match HEAD and
// compressed sidecars must decode to an independently accepted file.
export async function viteOutput(
  root: string,
  name: string,
  tracked: (file: string) => Promise<string>,
  listPublic: (prefix: string) => Promise<string>,
) {
  const match = /^(.*\/)?(dist|\.cache)\/$/.exec(name);
  if (!match) return false;
  const project = match[1] ?? "";
  const base = join(root, name);
  if (match[2] === ".cache") {
    const info = await lstat(base);
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o022 ||
      (await realpath(base)) !== join(root, name.slice(0, -1))
    )
      return false;
    const children = await readdir(base, { withFileTypes: true });
    if (!children.length || children.length > 10) return false;
    for (const child of children) {
      if (
        !child.isDirectory() ||
        !(await verifyBundle(join(base, child.name), project, tracked, listPublic))
      )
        return false;
    }
    return true;
  }
  return verifyBundle(join(root, name.slice(0, -1)), project, tracked, listPublic);
}
// Recognize a single minified esbuild side bundle without running project code.
async function sideBundle(
  script: string,
  project: string,
  tracked: (file: string) => Promise<string>,
) {
  const step = /^vite build && node ([\w-]+\.m?js)$/.exec(script);
  if (!step) return null;
  const producer = await tracked(project + step[1]).catch(() => "");
  if (
    !/import\s*\{\s*build\s*\}\s*from\s*['"]esbuild['"]/.test(producer) ||
    !/\bbuild\(\s*\{/.test(producer) ||
    !/\bbundle:\s*true\b/.test(producer) ||
    !/\bminify:\s*true\b/.test(producer)
  )
    return null;
  return /\boutfile:\s*['"]dist\/([\w-]+\/[\w-]+\.js)['"]/.exec(producer)?.[1] ?? null;
}

async function verifySideBundle(
  base: string,
  extra: string,
  files: Set<string>,
  blobs: Map<string, string>,
) {
  if (!files.has(extra) || blobs.has(extra)) return false;
  const page = extra.split("/")[0] + "/index.html";
  if (!files.has(page) || !blobs.has(page)) return false;
  const markup = (await bytes(join(base, page))).toString();
  const bundle = (await bytes(join(base, extra))).toString();
  if (
    ![...markup.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/g)].some(
      (m) => m[1] === "/" + extra,
    ) ||
    !bundle.startsWith("(()=>{var ") ||
    !bundle.includes("Object.defineProperty;") ||
    !/\}\)\(\);(?:\s*\/\*![\s\S]*?\*\/)?\s*$/.test(bundle)
  )
    return false;
  return true;
}

async function viteBuild(project: string, tracked: (file: string) => Promise<string>) {
  const manifest = await tracked(project + "package.json").catch(() => "");
  if (!manifest) return false;
  const pkg = JSON.parse(manifest);
  if (!(pkg.devDependencies?.vite || pkg.dependencies?.vite)) return false;
  const script = pkg.scripts?.build;
  if (script === "vite build") return null;
  if (!(pkg.devDependencies?.esbuild || pkg.dependencies?.esbuild)) return false;
  return (await sideBundle(script, project, tracked)) ?? false;
}
async function verifyBundle(
  base: string,
  project: string,
  tracked: (file: string) => Promise<string>,
  listPublic: (prefix: string) => Promise<string>,
) {
  const extra = await viteBuild(project, tracked);
  if (extra === false) return false;
  const files = await outputFiles(base);
  if (!files?.has("index.html")) return false;
  const html = (await bytes(join(base, "index.html"))).toString();
  const entry =
    /<script\b[^>]*\bsrc=["'](?:\.?\/)?(?:[\w-]+\/)*(assets\/[\w.-]+-[\w-]{8}\.js)["']/.exec(
      html,
    )?.[1];
  if (!entry || !files.has(entry)) return false;
  const prefix = project + "public/";
  const blobs = publicFiles(await listPublic(prefix), prefix);
  if (extra && !(await verifySideBundle(base, extra, files, blobs))) return false;
  for (const file of files) {
    if (file === extra) continue;
    if (
      file === "features.json" &&
      !blobs.has(file) &&
      (await featureManifest(base, files, tracked, project))
    )
      continue;
    if (!(await verifyFile(base, file, files, blobs))) return false;
  }
  return true;
}
