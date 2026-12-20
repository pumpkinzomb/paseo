import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function validateKey(key) {
  const stat = fs.lstatSync(key);
  if (
    !stat.isFile() ||
    stat.uid !== process.getuid() ||
    stat.nlink !== 1 ||
    stat.mode & 0o077 ||
    !key.endsWith(".p8")
  )
    throw Error("Use a private, owner-only .p8 file");
}
export function authentication(env) {
  const {
    NEKO_NOTARY_KEY: key,
    NEKO_NOTARY_KEY_ID: id,
    NEKO_NOTARY_ISSUER: issuer,
    NEKO_NOTARY_PROFILE: profile,
    NEKO_NOTARY_KEYCHAIN: chain,
  } = env;
  if ([key, id, issuer].some((v) => v !== undefined)) {
    if (
      profile ||
      chain ||
      !key ||
      !path.isAbsolute(key) ||
      !/^[A-Z0-9]{10,}$/.test(id ?? "") ||
      (issuer !== undefined && !uuid.test(issuer))
    )
      throw Error("Invalid or mixed App Store Connect key settings");
    validateKey(key);
    return ["--key", key, "--key-id", id, ...(issuer ? ["--issuer", issuer] : [])];
  }
  if (!/^[\w.-]{1,100}$/.test(profile ?? "Paseo-Notary") || (chain && !path.isAbsolute(chain)))
    throw Error("Invalid notary profile or keychain");
  return ["--keychain-profile", profile ?? "Paseo-Notary", ...(chain ? ["--keychain", chain] : [])];
}

export function apple(auth) {
  return (command, args = []) => {
    const stapling = command === "stapler";
    const flags = stapling
      ? []
      : [...auth, ...(command === "log" ? [] : ["--output-format", "json"])];
    let output;
    try {
      output = execFileSync(
        "/usr/bin/xcrun",
        [...(stapling ? [] : ["notarytool"]), command, ...args, ...flags],
        {
          encoding: "utf8",
          stdio: "pipe",
          timeout: command === "submit" ? 1800000 : 120000,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
    } catch (error) {
      const detail = String(error.stderr);
      const transient =
        error.code === "ETIMEDOUT" ||
        /NSURLErrorDomain|HTTP.*\b5\d\d\b|timed out|connection lost/i.test(detail);
      let reason = "Apple tool failed";
      if (transient) reason = "temporary network failure";
      else if (/keychain|credentials|401|403/i.test(detail))
        reason = "check account and keychain access";
      throw Object.assign(Error(command + " failed: " + reason), { transient });
    }
    return stapling ? null : JSON.parse(output);
  };
}

export async function retry(fn, delay = sleep) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!error.transient || attempt >= 3) throw error;
      await delay(5000 * 2 ** attempt);
    }
  }
}

function save(file, record) {
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(record) + "\n", { mode: 0o600, flag: "wx", flush: true });
  fs.renameSync(tmp, file);
}

// An upload may reach Apple even if the response is lost. Claim once and never
// silently resubmit. An operator may recover a lost ID from Apple's history.
export async function submitOrResume({ state, archive, sha256, call, recoverId, delay = sleep }) {
  const file = path.join(state, "submission.json");
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw Error("Missing archive digest");
  if (recoverId !== undefined && !uuid.test(recoverId)) throw Error("Invalid recovery ID");
  const id = resolveSubmission({ file, state, archive, sha256, call, recoverId });
  for (let i = 0; i < 120; i++) {
    const info = await retry(() => call("info", [id]), delay);
    if (info.id !== id) throw Error("Submission ID mismatch");
    if (info.status === "Accepted") {
      const log = await retry(() => call("log", [id]), delay);
      if (
        log.jobId?.toLowerCase() !== id.toLowerCase() ||
        log.sha256?.toLowerCase() !== sha256 ||
        log.status !== "Accepted"
      )
        throw Error("Apple receipt does not match the signed archive");
      save(file, { id, sha256 });
      save(path.join(state, "notary-log.json"), log);
      return id;
    }
    if (info.status !== "In Progress")
      throw Error("Notarization did not pass. Inspect Apple submission " + id);
    await delay(15000);
  }
  throw Error("Apple still processing. Resume submission " + id);
}

function resolveSubmission({ file, state, archive, sha256, call, recoverId }) {
  const legacy = path.join(state, "submitted.json");
  if (!fs.existsSync(file) && !recoverId && fs.existsSync(legacy)) {
    const data = fs.readFileSync(legacy, "utf8").trim();
    if (!data || !uuid.test(JSON.parse(data).id))
      throw Error("Legacy submission outcome unknown. Reconcile Apple history first.");
    recoverId = JSON.parse(data).id;
  }
  let id;
  if (fs.existsSync(file)) {
    const prior = JSON.parse(fs.readFileSync(file, "utf8"));
    if (prior.sha256 !== sha256) throw Error("Archive differs from previous submission");
    if (prior.id && recoverId && prior.id !== recoverId) throw Error("Conflicting submission ID");
    id = prior.id ?? recoverId;
    if (!id)
      throw Error(
        "Upload outcome unknown. Check Apple history and provide the submission ID to resume.",
      );
  } else {
    fs.writeFileSync(file, JSON.stringify({ sha256 }), { mode: 0o600, flag: "wx", flush: true });
    id = recoverId ?? call("submit", [archive, "--no-wait"]).id;
  }
  if (!uuid.test(id)) throw Error("Missing Apple submission ID");
  if (!recoverId) save(file, { id, sha256 });
  return id;
}

// Only the release entry point opts in to the operator's machine-local team.
export function releaseAuthentication(env, home) {
  if (
    ["KEY", "KEY_ID", "ISSUER", "PROFILE", "KEYCHAIN"].some(
      (key) => env["NEKO_NOTARY_" + key] !== undefined,
    )
  )
    return authentication(env);
  const dir = path.join(home, ".config/neko/notary");
  const file = path.join(dir, "team.json");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return authentication(env);
  const parent = fs.lstatSync(dir);
  if (
    !stat.isFile() ||
    stat.uid !== process.getuid() ||
    stat.mode & 0o077 ||
    stat.size > 1024 ||
    parent.uid !== process.getuid() ||
    parent.mode & 0o077 ||
    fs.realpathSync(file) !== file
  )
    throw Error("Unsafe local notary configuration");
  const { teamId, keyId, issuer } = JSON.parse(fs.readFileSync(file, "utf8"));
  if (
    !/^[A-Z0-9]{10}$/.test(teamId) ||
    teamId !== env.PASEO_SIGNING_TEAM_ID ||
    !uuid.test(issuer) ||
    !/^[A-Z0-9]{10,}$/.test(keyId)
  )
    throw Error("Local notary settings do not match the signing team");
  return authentication({
    NEKO_NOTARY_KEY: path.join(dir, "AuthKey_" + keyId + ".p8"),
    NEKO_NOTARY_KEY_ID: keyId,
    NEKO_NOTARY_ISSUER: issuer,
  });
}
