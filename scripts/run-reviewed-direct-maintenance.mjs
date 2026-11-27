// Fixed operator entrypoint: preserve the existing exact signed Apply launcher;
// after verified normal reopen, automatically settle the same owned artifact.
// "settle-only" never invokes Apply/relaunch and provides exact crash retry.
import fs from "node:fs/promises";
import { constants } from "node:fs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { promisify, isDeepStrictEqual as equal } from "node:util";
import {
  runReviewedDirectMaintenanceAndSettle,
  settleNativeDirectMaintenanceCustody,
} from "./native-direct-maintenance-custody.mjs";

const execute = promisify(execFile);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hashPattern = /^[a-f0-9]{64}$/;
const stamp = (s) => [s.dev, s.ino, s.uid, s.mode, s.size, s.nlink, s.mtimeNs, s.ctimeNs];

async function privateFile(file, expected, executable = false) {
  const h = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await h.stat({ bigint: true });
    if (
      !s.isFile() ||
      s.uid !== BigInt(process.getuid()) ||
      s.nlink !== 1n ||
      (s.mode & 0o777n) !== (executable ? 0o700n : 0o600n) ||
      s.size > 65536n ||
      (await fs.realpath(file)) !== file
    )
      throw Error("Untrusted fixed direct operator packet");
    const bytes = await h.readFile();
    if (
      !equal(stamp(await fs.lstat(file, { bigint: true })), stamp(s)) ||
      (expected && (!hashPattern.test(expected) || sha(bytes) !== expected))
    )
      throw Error("Reviewed direct operator packet changed");
    return bytes;
  } finally {
    await h.close();
  }
}
async function run([mode, packet, packetSha, applyRunnerSha, ...rest]) {
  if (
    rest.length ||
    !["apply-once", "settle-only"].includes(mode) ||
    (mode === "settle-only" && applyRunnerSha) ||
    !path.isAbsolute(packet ?? "") ||
    path.normalize(packet) !== packet ||
    !hashPattern.test(packetSha ?? "") ||
    (await fs.realpath(packet)) !== packet
  )
    throw Error("Exact fixed direct-maintenance operation and reviewed packet required");
  const root = await fs.lstat(packet, { bigint: true });
  if (
    !root.isDirectory() ||
    root.uid !== BigInt(process.getuid()) ||
    (root.mode & 0o777n) !== 0o700n
  )
    throw Error("Untrusted direct release packet directory");
  const privateBinding = path.join(packet, "direct-maintenance-custody-v1.json");
  const binding = JSON.parse(await privateFile(privateBinding, packetSha));
  if (mode === "settle-only") return settleNativeDirectMaintenanceCustody(binding);
  if (
    !hashPattern.test(applyRunnerSha ?? "") ||
    binding.archiveOnly ||
    binding.historicalSuccessor ||
    binding.expectedApplyRunnerSha256 !== applyRunnerSha
  )
    throw Error("Exact independently reviewed signed Apply runner required");
  const script = path.join(packet, "apply-exact-maintenance.sh");
  return runReviewedDirectMaintenanceAndSettle(binding, async () => {
    await privateFile(privateBinding, packetSha);
    await privateFile(script, applyRunnerSha, true);
    if (!equal(stamp(await fs.lstat(packet, { bigint: true })), stamp(root)))
      throw Error("Reviewed direct operator directory changed");
    const reply = await execute(script, [binding.planSha256], {
      timeout: 300000,
      maxBuffer: 65536,
    });
    const output =
      reply.stdout.trim() ||
      (await privateFile(path.join(packet, "maintenance-apply.log"))).toString("utf8").trim();
    return JSON.parse(output);
  });
}
try {
  console.log(JSON.stringify(await run(process.argv.slice(2))));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Direct maintenance confirmation failed");
  process.exitCode = 1;
}
