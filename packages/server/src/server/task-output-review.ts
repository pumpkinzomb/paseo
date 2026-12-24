import { crc32 } from "node:zlib";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createHash, X509Certificate } from "node:crypto";
import { lstat, realpath, readdir } from "node:fs/promises";
import path from "node:path";

// A parser accepting the first PEM block is insufficient. Account for every
// line, reject other block types, and require each DER payload to round-trip.
export function publicCertificatesOnly(bytes: Buffer) {
  const text = bytes.toString("utf8");
  if (text.includes("PRIVATE KEY") || !Buffer.from(text).equals(bytes)) return false;
  let payload: string | undefined;
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (payload === undefined) {
      if (
        !line ||
        /^# (?:Issuer|Subject|Label|Serial|(?:MD5|SHA1|SHA256) Fingerprint): [^#\p{Cc}]+$/u.test(
          line,
        )
      )
        continue;
      if (line !== "-----BEGIN CERTIFICATE-----") return false;
      payload = "";
    } else if (line === "-----END CERTIFICATE-----") {
      try {
        const certificate = new X509Certificate(Buffer.from(payload, "base64"));
        if (certificate.raw.toString("base64") !== payload) return false;
      } catch {
        return false;
      }
      count++;
      payload = undefined;
    } else {
      if (!/^[a-zA-Z0-9+/]+={0,2}$/.test(line)) return false;
      payload += line;
    }
  }
  return count > 0 && payload === undefined;
}

async function publicBundle(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
      throw Error("Certificate review unavailable");
    const bytes = await handle.readFile();
    if (!publicCertificatesOnly(bytes)) throw Error("Private or unknown PEM requires owner review");
    return createHash("sha256").update(bytes).digest("hex");
  } finally {
    await handle.close();
  }
}

async function readRegular(file: string) {
  const h = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await h.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
      throw Error("Package verification unavailable");
    return await h.readFile();
  } finally {
    await h.close();
  }
}

async function indexModules(dir: string, files: Map<string, string>) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith(".dist-info")) continue;
    const record = path.join(dir, entry.name, "RECORD");
    // Missing metadata is not proof for any module. Other distributions can still prove their own files.
    const resolved = await realpath(record).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (resolved !== record) continue;
    for (const line of (await readRegular(record)).toString().split(/\r?\n/)) {
      const [name, digest] = line.split(",");
      if (name?.endsWith("/credentials.py") && digest) files.set(name, digest);
    }
  }
}

// A module named credentials is not a credential store. Require the installed
// distribution's exact file digest and show the provenance to the reviewer.
async function installedModule(
  root: string,
  file: string,
  receipts: Map<string, Map<string, string>>,
) {
  const source = file.replace(
    /[/\\]__pycache__[/\\]credentials\.cpython-\d+(?:\.opt-\d+)?\.pyc$/,
    path.sep + "credentials.py",
  );
  if (path.basename(source) !== "credentials.py" || (await realpath(source)) !== source)
    return false;
  let dir = path.dirname(source);
  while (dir !== root && dir.startsWith(root + path.sep)) {
    const relative = path.relative(dir, source).split(path.sep).join("/");
    let files = receipts.get(dir);
    if (!files) {
      files = new Map();
      receipts.set(dir, files);
      await indexModules(dir, files);
    }
    if (files.has(relative))
      return (
        files.get(relative) ===
        "sha256=" +
          createHash("sha256")
            .update(await readRegular(source))
            .digest("base64url")
      );
    dir = path.dirname(dir);
  }
  return false;
}

function privatePath(relative: string) {
  return relative
    .split(path.sep)
    .some((part) =>
      /^(?:\.git|\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|credentials(?:\..*)?|.*\.(?:db|sqlite3?|key|p12|kdbx)(?:-wal|-shm)?)$/i.test(
        part,
      ),
    );
}

async function checkedRoots(root: string, paths: string[]) {
  const pending: string[] = [];
  for (const name of [...paths].sort()) {
    const relative = name.replace(/\/$/, "");
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative.split(/[\\/]/).some((c) => !c || c === ".." || c === ".")
    )
      throw Error("Invalid ignored path");
    const file = path.join(root, relative);
    if ((await realpath(path.dirname(file))) !== path.dirname(file))
      throw Error("Ignored parent changed");
    pending.push(file);
  }
  return pending;
}

// Old reviewed commands used the checkout as TMPDIR. Only admit intact Node
// compile cache records when classifying disposable output. Recheck before retirement.
export async function verifiedNodeCache(root: string) {
  const base = path.join(root, "node-compile-cache");
  const owner = await lstat(root);
  const directory = async (dir: string) => {
    const stat = await lstat(dir);
    if (
      !stat.isDirectory() ||
      stat.uid !== owner.uid ||
      stat.dev !== owner.dev ||
      (await realpath(dir)) !== dir
    )
      throw Error("Unsafe cache");
    return readdir(dir);
  };
  let bytes = 0,
    count = 0;
  for (const version of await directory(base)) {
    if (!/^v\d+\.\d+\.\d+-[a-z0-9_]+-[a-f0-9]{8}(?:-\d+)?$/.test(version)) return false;
    const dir = path.join(base, version);
    for (const key of await directory(dir)) {
      if (!/^[a-f0-9]{8}$/.test(key) || ++count > 4096) return false;
      const file = path.join(dir, key);
      const stat = await lstat(file);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.dev !== owner.dev ||
        stat.uid !== owner.uid ||
        (bytes += stat.size) > 64 * 1024 * 1024
      )
        return false;
      const data = await readRegular(file);
      if (
        data.length < 24 ||
        data.readUInt32LE(0) !== 0x8adfdbb2 ||
        data.readUInt32LE(8) !== data.length - 20 ||
        data.readUInt32LE(16) !== crc32(data.subarray(20)) ||
        data.readUInt16LE(22) !== 0xc0de
      )
        return false;
    }
  }
  return count > 0;
}

// Bind an owning lead's decision to one ignored inventory. Never read file contents
// or follow a link, including links to shared caches outside the checkout.
export async function outputSnapshot(root: string, id: string, paths: string[]) {
  const owner = await lstat(root);
  if (!owner.isDirectory() || (await realpath(root)) !== root) throw Error("Task root changed");
  const hash = createHash("sha256").update(JSON.stringify([id, owner.dev, owner.ino]));
  const receipts = new Map<string, Map<string, string>>();
  const verifiedModules: string[] = [];
  let count = 0;
  const pending = await checkedRoots(root, paths);
  while (pending.length) {
    const file = pending.pop()!;
    const relative = path.relative(root, file);
    if (++count > 150000) throw Error("Oversized ignored data requires separate review");
    if (privatePath(relative)) {
      if (privatePath(path.dirname(relative)) || !(await installedModule(root, file, receipts)))
        throw Error("Private ignored data requires separate review");
      verifiedModules.push(relative);
    }
    const stat = await lstat(file);
    if (
      stat.dev !== owner.dev ||
      stat.uid !== owner.uid ||
      !(stat.isFile() || stat.isDirectory() || stat.isSymbolicLink())
    )
      throw Error("Foreign or active ignored data");
    if (/\.pem$/i.test(relative)) {
      if (!stat.isFile()) throw Error("Unknown PEM requires owner review");
      hash.update(await publicBundle(file));
    }
    hash.update(
      JSON.stringify([relative, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs]),
    );
    if (stat.isDirectory()) {
      if ((await realpath(file)) !== file) throw Error("Ignored directory changed");
      for (const child of (await readdir(file)).sort()) pending.push(path.join(file, child));
    }
  }
  return { snapshot: hash.digest("hex"), entries: count, paths, verifiedModules };
}
