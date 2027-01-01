import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  loginSessionLaunchArgs,
  verifyReviewedMaintenanceBytes,
  completedLoginSessionOutput,
  verifyLoginSessionApplyResult,
} from "./launch-signed-maintenance-in-login-session.mjs";

test("dispatches only the exact staged path and approval to the user's GUI login launcher", () => {
  const base = "/Users/test/Work With Spaces/.paseo-installed/candidates/" + "a".repeat(32);
  const digest = "1".repeat(64);
  const app = base + "/Neko Agent.app";
  const stdout = base + "/apply/stdout", stderr = base + "/apply/stderr";
  assert.deepEqual(loginSessionLaunchArgs(app, digest, stdout, stderr), [
    "-n", "-g", "-j", "-a", app, "--stdout", stdout, "--stderr", stderr,
    "--args", "--paseo-installed-maintenance=apply:" + digest,
  ]);
  assert.throws(() => loginSessionLaunchArgs("/Users/test/Documents/Paseo/Neko Agent.app", digest, stdout, stderr));
  assert.throws(() => loginSessionLaunchArgs(base + "/candidate.app", digest, stdout, stderr));
  assert.throws(() => loginSessionLaunchArgs(app, "arbitrary command", stdout, stderr));
  assert.throws(() => loginSessionLaunchArgs(app + "/Contents/MacOS/Paseo", digest, stdout, stderr));
  assert.throws(() => loginSessionLaunchArgs(app, digest, stdout, stdout));
});

test("LaunchServices success alone is not signed maintenance completion", () => {
  const digest = "1".repeat(64), revision = "2".repeat(40);
  const complete = { operation: "apply", state: "complete", digest, revision };
  assert.equal(verifyLoginSessionApplyResult(complete, digest, revision), complete);
  for (const wrong of [{}, { ...complete, state: "ready" }, { ...complete, digest: "3".repeat(64) },
    { ...complete, revision: "4".repeat(40) }])
    assert.throws(() => verifyLoginSessionApplyResult(wrong, digest, revision), /do not retry/);
});


test("progress and a partial receipt do not complete the asynchronously launched install", () => {
  const digest = "1".repeat(64), revision = "2".repeat(40);
  const progress = JSON.stringify({ operation: "waiting-for-user-normal-shutdown" }) + "\n";
  const complete = { operation: "apply", state: "complete", digest, revision };
  assert.equal(completedLoginSessionOutput(progress + JSON.stringify(complete), digest, revision), null);
  assert.deepEqual(completedLoginSessionOutput(progress + JSON.stringify(complete) + "\n", digest, revision), complete);
  assert.throws(() => completedLoginSessionOutput(progress + '{"ok":false}\n', digest, revision), /do not retry/);
});

test("matches the native raw-byte digest and rejects a trailing newline", () => {
  const plan = { approval: { capability: { token: "f".repeat(32) } }, title: "설치 검증" };
  const bytes = JSON.stringify(plan);
  const hash = data => createHash("sha256").update(data).digest("hex");
  assert.deepEqual(verifyReviewedMaintenanceBytes(bytes, hash(bytes)), plan);
  assert.throws(() => verifyReviewedMaintenanceBytes(bytes + "\n", hash(bytes)), /bytes do not match/);
  assert.throws(() => verifyReviewedMaintenanceBytes(bytes + "\n", hash(bytes + "\n")), /canonical/);
});

test("surface runtime contention without echoing arbitrary native error details", () => {
  const failure = (error) => completedLoginSessionOutput(JSON.stringify({ ok: false, error }) + "\n");
  assert.throws(() => failure("Error: Maintenance waits for mapped app/runtime consumers 321,654"), /321,654/);
  assert.throws(() => failure("secret"), /Native maintenance reported failure/);
});
