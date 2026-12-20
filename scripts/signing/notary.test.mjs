import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { releaseAuthentication, authentication, submitOrResume } from "./notary.mjs";
import policy from "./developer-id-policy.cjs";

const id = "ef5ee0aa-62b2-42ce-a0dd-8eccf19dbe10";
const sha256 = "a".repeat(64);
function fixture(t) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "notary-test-"));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const calls = [];
  const call = (cmd) => {
    calls.push(cmd);
    if (cmd === "submit") return { id };
    if (cmd === "info") return { id, status: "Accepted" };
    if (cmd === "log") return { jobId: id, sha256, status: "Accepted" };
    throw Error(cmd);
  };
  return { state, sha256, archive: "signed.zip", calls, call, delay: async () => {} };
}

test("team and individual keys never silently fall back to login", (t) => {
  const { state } = fixture(t);
  const key = path.join(state, "private.p8");
  fs.writeFileSync(key, "fixture", { mode: 0o600 });
  const env = { NEKO_NOTARY_KEY: key, NEKO_NOTARY_KEY_ID: "ABCDEFGHIJ" };
  assert.deepEqual(authentication(env), ["--key", key, "--key-id", "ABCDEFGHIJ"]);
  assert.deepEqual(authentication({ ...env, NEKO_NOTARY_ISSUER: id }).slice(-2), ["--issuer", id]);
  assert.throws(() => authentication({ ...env, NEKO_NOTARY_PROFILE: "other" }));
  assert.throws(() => authentication({ NEKO_NOTARY_KEY: key }));
  fs.chmodSync(key, 0o644);
  assert.throws(() => authentication(env));
  assert.deepEqual(authentication({}), ["--keychain-profile", "Paseo-Notary"]);
});
test("selects the configured signing keychain for identity inspection", () => {
  const identity = "Developer ID Application: Test (A1B2C3D4E5)";
  const env = {
    CSC_KEYCHAIN: "/Users/test/Signing.keychain-db",
    PASEO_SIGNING_IDENTITY: identity,
    PASEO_SIGNING_TEAM_ID: "A1B2C3D4E5",
  };
  policy.preflight(env, (_, args) => {
    assert.equal(args.at(-1), env.CSC_KEYCHAIN);
    return "  1) " + "a".repeat(40) + ' "' + identity + '"';
  });
  assert.throws(() => policy.preflight({ ...env, CSC_KEYCHAIN: "relative" }));
});
test("resumes one submission after interruption, handles pending status and transient errors", async (t) => {
  const f = fixture(t);
  let count = 0;
  const input = {
    ...f,
    call: (cmd) => {
      if (cmd === "info") {
        count++;
        if (count === 1) throw Error("interrupted");
        if (count === 2) throw Object.assign(Error("network"), { transient: true });
        if (count === 3) return { id, status: "In Progress" };
      }
      return f.call(cmd);
    },
  };
  await assert.rejects(submitOrResume(input), /interrupted/);
  assert.equal(await submitOrResume(input), id);
  assert.equal(count, 4);
  assert.deepEqual(f.calls, ["submit", "info", "log"]);
  await assert.rejects(submitOrResume({ ...f, sha256: "b".repeat(64) }), /differs/);
});
test("a lost upload response requires reconciliation and never repeats an upload", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    submitOrResume({
      ...f,
      call: () => {
        throw Error("lost");
      },
    }),
    /lost/,
  );
  await assert.rejects(submitOrResume(f), /unknown/);
  await submitOrResume({ ...f, recoverId: id });
  assert.deepEqual(f.calls, ["info", "log"]);
});
test("rejects an unrelated ticket and an invalid result", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    submitOrResume({
      ...f,
      call: (cmd) =>
        cmd === "log" ? { jobId: id, status: "Accepted", sha256: "b".repeat(64) } : f.call(cmd),
    }),
    /does not match/,
  );
  await assert.rejects(
    submitOrResume({ ...f, call: () => ({ id, status: "Invalid" }) }),
    /did not pass/,
  );
  assert.equal(fs.existsSync(path.join(f.state, "notary-log.json")), false);
});
test("resumes a legacy submitted.json file and refuses ambiguous prior attempts", async (t) => {
  const f = fixture(t);
  const file = path.join(f.state, "submitted.json");
  fs.writeFileSync(file, "");
  await assert.rejects(submitOrResume(f), /unknown/);
  fs.writeFileSync(file, JSON.stringify({ id }));
  await submitOrResume(f);
  assert.deepEqual(f.calls, ["info", "log"]);
});

test("machine-local notary settings pin the signing team and fail closed if the key disappears", (t) => {
  const home = fs.realpathSync(fixture(t).state);
  const dir = path.join(home, ".config/neko/notary");
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const teamId = "ABC1234567",
    keyId = "ABCDEFGHIJ",
    env = { PASEO_SIGNING_TEAM_ID: teamId };
  assert.deepEqual(releaseAuthentication(env, home), authentication({}));
  fs.writeFileSync(path.join(dir, "team.json"), JSON.stringify({ teamId, keyId, issuer: id }), {
    mode: 0o600,
  });
  assert.throws(() => releaseAuthentication(env, home));
  const key = path.join(dir, "AuthKey_" + keyId + ".p8");
  fs.writeFileSync(key, "fixture", { mode: 0o600 });
  assert.deepEqual(releaseAuthentication(env, home), [
    "--key",
    key,
    "--key-id",
    keyId,
    "--issuer",
    id,
  ]);
  assert.throws(() => releaseAuthentication({ PASEO_SIGNING_TEAM_ID: "OTHER12345" }, home));
  assert.deepEqual(releaseAuthentication({ NEKO_NOTARY_PROFILE: "override" }, home), [
    "--keychain-profile",
    "override",
  ]);
});
