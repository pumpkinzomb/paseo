import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { typecheckTaskCheckout } from "./task-typecheck.mjs";

const root = "/private/task";
const stale = "/private/main/node_modules/.bin";
const taskBin = path.join(root, "node_modules", ".bin");
const env = {
  PATH: [stale, "/usr/bin"].join(path.delimiter),
  NODE_PATH: "/private/main/node_modules",
};
const bins = ["tsgo", "tsc", "concurrently"];

test("a fresh managed Paseo checkout creates local declarations before typecheck", async () => {
  const calls = [];
  await typecheckTaskCheckout(root, {
    detect: async () => true,
    env,
    verify: async (cwd, config) => {
      calls.push(["verify", cwd, config]);
    },
    run: async (cwd, script, checkedEnv) => {
      calls.push(["npm", cwd, script]);
      assert.equal(checkedEnv.NODE_PATH, undefined);
      assert.deepEqual(checkedEnv.PATH.split(path.delimiter), [taskBin, "/usr/bin"]);
    },
  });
  assert.deepEqual(calls, [
    ["verify", root, { bins }],
    ["npm", root, "build:server"],
    ["verify", root, { bins, paseoTypecheck: true }],
    ["npm", root, "typecheck"],
  ]);
});

test("missing preparation or newly required local declaration never falls through to typecheck", async () => {
  const run = [];
  for (const failOnDeclarations of [false, true]) {
    run.length = 0;
    await assert.rejects(
      typecheckTaskCheckout(root, {
        detect: async () => true,
        env,
        verify: async (_cwd, config) => {
          if (!failOnDeclarations || config.paseoTypecheck)
            throw Error("missing task-local dependency");
        },
        run: async (_cwd, script) => {
          run.push(script);
        },
      }),
      /missing task-local dependency/,
    );
    assert.deepEqual(run, failOnDeclarations ? ["build:server"] : []);
  }
});

test("ordinary checkout keeps prior typecheck and environment unchanged", async () => {
  const run = [];
  await typecheckTaskCheckout(root, {
    detect: async () => false,
    env,
    verify: async () => assert.fail("normal checkout should not use managed receipt"),
    run: async (...args) => {
      run.push(args);
    },
  });
  assert.deepEqual(run, [[root, "typecheck", env]]);
});
