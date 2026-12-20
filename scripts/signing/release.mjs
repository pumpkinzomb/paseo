import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import policy from "./developer-id-policy.cjs";
import { apple, releaseAuthentication, retry, submitOrResume } from "./notary.mjs";
import { prepareManagedAttemptVerificationRoot } from "../prepare-managed-local-release.mjs";
import { verifyLocalBundle, readReleaseArchiveProof } from "../local-release-verification.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
function folder(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid() ||
    stat.mode & 0o077 ||
    fs.realpathSync(dir) !== dir
  )
    throw Error("Expected owner-only release directory");
  return dir;
}
// Reuse the managed producer's token, receipt, archive and ownership checks.
// Only the private verification directory is initialized. No extract is enrolled.
async function verifiedProof(attemptId, expectedToken) {
  const { root: verification } = await prepareManagedAttemptVerificationRoot({
    root,
    attemptId,
    expectedToken,
  });
  const dir = path.dirname(verification);
  const paths = {
    zip: path.join(dir, "candidate.zip"),
    original: path.join(dir, "output/mac-arm64/Paseo.app"),
  };
  const receipt = JSON.parse(fs.readFileSync(path.join(dir, "managed-release-proof.json"), "utf8"));
  const { archive } = await readReleaseArchiveProof(paths.zip);
  if (!isDeepStrictEqual(receipt.archive, archive))
    throw Error("Archive changed after verification");
  return { paths, archive, receipt };
}
async function notarize([attempt, token, recoverId], call) {
  const { receipt, paths, archive } = await verifiedProof(attempt, token);
  const head = execFileSync("/usr/bin/git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  if (head !== receipt.request.nextRevision) throw Error("Use the exact signed checkout");
  const build = receipt.request.buildVersion;
  const state = folder(path.join(path.dirname(root), "build-" + build + "-" + attempt.slice(8)));
  const app = path.join(folder(path.join(state, "stapled")), "Paseo.app");
  const verify = async (file) => {
    if (
      fs.realpathSync(file) !== file ||
      !isDeepStrictEqual(await verifyLocalBundle(file, receipt.request), receipt.original)
    )
      throw Error("Signed bundle differs from proof");
  };
  await verify(paths.original);
  if (!fs.existsSync(app)) {
    const stage = fs.mkdtempSync(path.join(state, "copy-"));
    const copy = path.join(stage, "Paseo.app");
    try {
      execFileSync("/usr/bin/ditto", [paths.original, copy]);
      await verify(copy);
      fs.renameSync(copy, app);
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  await verify(app);
  const id = await submitOrResume({
    state,
    archive: paths.zip,
    sha256: archive.sha256,
    call,
    recoverId,
  });
  const checked = await verifiedProof(attempt, token);
  if (!isDeepStrictEqual(checked.receipt, receipt))
    throw Error("Receipt changed during submission");
  await verify(app);
  await retry(() => call("stapler", ["staple", app]));
  call("stapler", ["validate", app]);
  execFileSync("/usr/sbin/spctl", ["--assess", "--type", "execute", app]);
  await verify(app);
  const marker = path.join(state, "notary-and-staple.ok");
  if (!fs.existsSync(marker)) fs.writeFileSync(marker, build + "\n", { flag: "wx", mode: 0o600 });
  if (fs.readFileSync(marker, "utf8").trim() !== build) throw Error("Build marker mismatch");
  console.log(JSON.stringify({ build, state, app, id, status: "Accepted" }));
}

async function main([action, ...args]) {
  if (process.platform !== "darwin") throw Error("Requires macOS");
  if (!{ check: [0], prepare: [3, 4], notarize: [2, 3] }[action]?.includes(args.length))
    throw Error(
      "Use check | prepare VERSION BUILD PREDECESSOR [--ephemeral-extract] | notarize ATTEMPT TOKEN [SUBMISSION_ID]",
    );
  const auth = releaseAuthentication(process.env, os.homedir());
  const call = apple(auth);
  if (action !== "notarize") {
    const { identity } = policy.preflight();
    const keychain = process.env.CSC_KEYCHAIN;
    // A valid identity listing does not prove that codesign can use its private key.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neko-sign-check-"));
    try {
      const probe = path.join(dir, "probe");
      execFileSync("/usr/bin/clang", ["-x", "c", "-", "-o", probe], {
        input: "int main(void){return 0;}",
        timeout: 30000,
        stdio: "pipe",
      });
      execFileSync(
        "/usr/bin/codesign",
        [
          "--dryrun",
          "--force",
          "--timestamp=none",
          "--sign",
          identity,
          ...(keychain ? ["--keychain", keychain] : []),
          probe,
        ],
        { timeout: 30000, stdio: "pipe" },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    console.error("Developer ID signing dry run passed");
  }
  await retry(() => call("history"));
  console.error(
    "Apple authentication verified using " + (auth[0] === "--key" ? "API key" : "Keychain profile"),
  );
  if (action === "notarize") return notarize(args, call);
  if (action === "prepare") {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith("NEKO_NOTARY_")) delete env[key];
    execFileSync(
      process.execPath,
      ["scripts/prepare-managed-local-release.mjs", "prepare", ...args],
      { env, stdio: "inherit", cwd: root },
    );
  }
}
process.umask(0o077);
main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
