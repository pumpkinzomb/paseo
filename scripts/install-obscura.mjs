// Optional per-user engine. Never download executable code during a browser request.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
if (process.platform !== "darwin" || process.arch !== "arm64")
  throw new Error("Apple silicon macOS only");
const root = join(homedir(), "Library/Application Support/Neko Agent/engines/obscura-0.2.9");
mkdirSync(root, { recursive: true, mode: 0o700 });
const stage = mkdtempSync(join(root, ".install-"));
function verify(file, hash) {
  if (createHash("sha256").update(readFileSync(file)).digest("hex") !== hash)
    throw new Error("Engine checksum mismatch");
}
try {
  const archive = process.argv[2] || join(stage, "engine.tar.gz");
  if (!process.argv[2])
    execFileSync("/usr/bin/curl", [
      "-fsSL",
      "--proto",
      "=https",
      "--max-time",
      "120",
      "-o",
      archive,
      "https://github.com/h4ckf0r0day/obscura/releases/download/v0.2.9/obscura-aarch64-macos-no-render.tar.gz",
    ]);
  verify(archive, "b3de912fbe7a890cf1e148d19f3e97133a6fe2f2df7f54e9619d9a92f482777f");
  execFileSync("/usr/bin/tar", ["-xzf", archive, "-C", stage, "obscura"]);
  const exe = join(stage, "obscura");
  verify(exe, "f38b86b84c97e679f20ef814eeb26198bfbd6451fe7a7fcadf4c3049395b012f");
  chmodSync(exe, 0o700);
  renameSync(exe, join(root, "obscura"));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
