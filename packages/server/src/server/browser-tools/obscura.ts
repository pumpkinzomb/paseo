import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const version = "0.2.9";
const archiveHash = "b3de912fbe7a890cf1e148d19f3e97133a6fe2f2df7f54e9619d9a92f482777f";
const binaryHash = "f38b86b84c97e679f20ef814eeb26198bfbd6451fe7a7fcadf4c3049395b012f";
const url =
  "https://github.com/h4ckf0r0day/obscura/releases/download/v" +
  version +
  "/obscura-aarch64-macos-no-render.tar.gz";
const run = promisify(execFile);
const root = () =>
  join(homedir(), "Library/Application Support/Neko Agent/engines", "obscura-" + version);
const supported = () => process.platform === "darwin" && process.arch === "arm64";
let verified: string | undefined;

async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const part of createReadStream(file)) hash.update(part);
  return hash.digest("hex");
}
async function check(binary: string) {
  const st = await lstat(binary).catch(() => undefined);
  if (!st?.isFile() || st.uid !== process.getuid?.() || st.mode & 0o022 || !(st.mode & 0o100))
    return false;
  const key = [binary, st.dev, st.ino, st.ctimeMs, st.size].join(":");
  if (verified === key) return true;
  if ((await digest(binary)) !== binaryHash) return false;
  verified = key;
  return true;
}
export async function obscuraEngine() {
  if (!supported()) return;
  const file = join(root(), "obscura");
  return (await check(file).catch(() => false)) ? file : undefined;
}
async function fetchArchive(target: string) {
  await run(
    "/usr/bin/curl",
    [
      "-q",
      "-fsSL",
      "--proto",
      "=https",
      "--proto-redir",
      "=https",
      "--max-time",
      "120",
      "--retry",
      "1",
      "-o",
      target,
      url,
    ],
    { timeout: 250000 },
  );
}

async function verifyVersion(binary: string) {
  const { stdout } = await run(binary, ["--version"], { timeout: 5000, maxBuffer: 4096 });
  if (stdout.trim() !== "obscura " + version) throw Error("Wrong Obscura runtime version");
}

// The manual installer and packaged daemon use the same artifact and validation.
// Only publish an executable after verifying both the archive and the staged file.
export async function provisionObscura(directory: string, localArchive?: string) {
  const binary = join(directory, "obscura");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const st = await lstat(directory);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o022)
    throw Error("Unsafe engine directory");
  if (await check(binary)) {
    await verifyVersion(binary);
    return "ready";
  }
  const stage = await mkdtemp(join(directory, ".install-"));
  try {
    const archive = localArchive ?? join(stage, "engine.tar.gz");
    if (!localArchive) await fetchArchive(archive);
    if ((await digest(archive)) !== archiveHash) throw Error("Obscura archive checksum mismatch");
    await run("/usr/bin/tar", ["-xzf", archive, "-C", stage, "obscura"], { timeout: 30000 });
    const file = join(stage, "obscura");
    if (!(await lstat(file)).isFile()) throw Error("Invalid Obscura executable");
    await chmod(file, 0o700);
    if (!(await check(file))) throw Error("Obscura executable checksum mismatch");
    await verifyVersion(file);
    await rename(file, binary);
    if (!(await check(binary))) throw Error("Installed Obscura verification failed");
    return "installed";
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
let pending: Promise<string> | undefined;
export async function ensureObscura(archive?: string) {
  if (!supported()) return "unsupported";
  pending ??= provisionObscura(root(), archive).finally(() => {
    pending = undefined;
  });
  return pending;
}
