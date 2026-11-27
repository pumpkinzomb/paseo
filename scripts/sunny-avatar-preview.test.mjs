import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fs.realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const entry = path.join(root, "scripts/sunny-avatar-preview.mjs");
const validEnv = { ...process.env, PASEO_WORKTREE_PATH: root, PASEO_PORT: "6789" };

function run(args, env = validEnv, cwd = root) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 1500,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /Sunny preview:/);
  return result.stderr;
}

test("the registered Sunny workspace service uses the supervised workspace mode", () => {
  const config = JSON.parse(fs.readFileSync(path.join(root, "paseo.json"), "utf8"));
  assert.deepEqual(config.scripts["sunny-avatar-preview"], {
    type: "service",
    command: "exec node ./scripts/sunny-avatar-preview.mjs --workspace-service",
  });
});

test("managed preview rejects missing, relative, or foreign workspace attestation", () => {
  for (const directory of ["", "scripts", os.tmpdir()]) {
    assert.match(
      run(["--workspace-service"], { ...validEnv, PASEO_WORKTREE_PATH: directory }),
      /does not match the registered script checkout/,
    );
  }
  assert.match(
    run(["--workspace-service"], validEnv, os.tmpdir()),
    /does not match the registered script checkout/,
  );
});

test("an invalid exact launch root cannot fall back to a valid inherited worktree", () => {
  assert.match(
    run(["--workspace-service"], { ...validEnv, PASEO_WORKSPACE_SCRIPT_ROOT: os.tmpdir() }),
    /does not match the registered script checkout/,
  );
  assert.match(
    run(["--workspace-service"], {
      ...validEnv,
      PASEO_WORKTREE_PATH: os.tmpdir(),
      PASEO_WORKSPACE_SCRIPT_ROOT: root,
      PASEO_PORT: "",
    }),
    /valid workspace service port/,
  );
});

test("managed preview accepts no default, zero, out-of-range, text or malformed service ports", () => {
  for (const port of ["", "0", "65536", "-1", " 6789", "06789", "6789x", "1e3", "123456"]) {
    assert.match(
      run(["--workspace-service"], { ...validEnv, PASEO_PORT: port }),
      /valid workspace service port/,
    );
  }
});

test("preview rejects unknown flags instead of bypassing the standalone lab checks", () => {
  assert.match(run(["--other"]), /Unknown Sunny preview mode/);
  assert.match(run(["--workspace-service", "--other"]), /Unknown Sunny preview mode/);
});
