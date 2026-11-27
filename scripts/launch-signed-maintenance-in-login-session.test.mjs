import test from "node:test";
import assert from "node:assert/strict";
import {
  loginSessionLaunchArgs,
  verifyLoginSessionApplyResult,
} from "./launch-signed-maintenance-in-login-session.mjs";

test("dispatches only the exact staged path and approval to the user's GUI login launcher", () => {
  const base = "/Users/test/Work With Spaces";
  const digest = "1".repeat(64);
  const app = base + "/candidate.app";
  const stdout = base + "/apply/stdout", stderr = base + "/apply/stderr";
  assert.deepEqual(loginSessionLaunchArgs(app, digest, stdout, stderr), [
    "-W", "-n", "-g", "-j", "-a", app, "--stdout", stdout, "--stderr", stderr,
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
