import test from "node:test";
import assert from "node:assert/strict";
import {
  loginSessionLaunchArgs,
  completedLoginSessionOutput,
  verifyLoginSessionApplyResult,
} from "./launch-signed-maintenance-in-login-session.mjs";

test("dispatches only the exact staged path and approval to the user's GUI login launcher", () => {
  const base = "/Users/test/Work With Spaces";
  const digest = "1".repeat(64);
  const app = base + "/candidate.app";
  const stdout = base + "/apply/stdout", stderr = base + "/apply/stderr";
  assert.deepEqual(loginSessionLaunchArgs(app, digest, stdout, stderr), [
    "-n", "-g", "-j", "-a", app, "--stdout", stdout, "--stderr", stderr,
    "--args", "--paseo-installed-maintenance=apply:" + digest,
  ]);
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
