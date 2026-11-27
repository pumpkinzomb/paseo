import assert from "node:assert/strict";
import test from "node:test";
import {
  validateWithPorts,
  validationEnvironment,
  validationPreflight,
  assertPreflightNode,
  runPreflightTests,
} from "./dev-update-validation.mjs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stageValidationChecks, runStageChecks } from "./dev-update.mjs";
import { spawnOwned } from "./dev-update-runtime.mjs";

test("preflight deadline closes its exact hanging child and stops later stages", async (t) => {
  const staging = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "preflight-deadline-")),
  );
  t.after(() => fs.rm(staging, { recursive: true, force: true }));
  const calls = [];
  let owned;
  await assert.rejects(
    runStageChecks({
      staging,
      checks: stageValidationChecks({ staging }),
      minFreeBytes: 0,
      env: {},
      runCheck: async (_stageCommand, args) => {
        calls.push(args);
        await runPreflightTests(
          staging,
          {},
          {
            timeoutMs: 30,
            launch: (_command, _args, options) => {
              owned = spawnOwned(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
              return owned;
            },
          },
        );
      },
    }),
    (error) => error.reason === "timeout" && error.retainedProcesses === false,
  );
  assert.equal(calls.length, 1);
  assert.equal(owned.closedAlready, true);
  assert.equal(owned.outcome.signal, "SIGTERM");
});

test("preflight cancellation before start never launches; after close leaves success intact", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled before start"));
  await assert.rejects(
    runPreflightTests(
      "/unused",
      {},
      {
        signal: controller.signal,
        launch: () => assert.fail("must not start"),
      },
    ),
    /cancelled before start/,
  );
  const after = new AbortController();
  await runPreflightTests(
    "/unused",
    {},
    {
      signal: after.signal,
      launch: () => {
        after.abort();
        return {
          closedAlready: true,
          closed: Promise.resolve({ code: 0 }),
          child: { kill: () => assert.fail("already closed") },
        };
      },
    },
  );
});

test("preflight cancellation closes only its acquired child", async () => {
  const controller = new AbortController();
  let owned;
  await assert.rejects(
    runPreflightTests(
      process.cwd(),
      {},
      {
        signal: controller.signal,
        launch: (_command, _args, options) => {
          owned = spawnOwned(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
          controller.abort();
          return owned;
        },
      },
    ),
    (error) => error.reason === "cancelled" && error.retainedProcesses === false,
  );
  assert.equal(owned.closedAlready, true);
});

test("unknown preflight lifetime crosses the CLI boundary without stage reclamation", async (t) => {
  const staging = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "preflight-unknown-")));
  t.after(() => fs.rm(staging, { recursive: true, force: true }));
  await fs.mkdir(path.join(staging, "scripts"));
  await fs.writeFile(path.join(staging, "scripts/dev-update-validation.mjs"), "process.exit(75)");
  await assert.rejects(
    runStageChecks({
      staging,
      checks: stageValidationChecks({ staging }),
      minFreeBytes: 0,
      env: {},
    }),
    (error) => error.retainedWorker === true && error.commandStopped === false,
  );
  const result = JSON.parse(await fs.readFile(path.join(staging, "failed-stage.json"), "utf8"));
  assert.equal(result.state, "failed-unknown");
  assert.equal(result.cleanup, null);
});

test("a failed preflight stops the supported staging runner before build commands", async (t) => {
  const staging = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "preflight-stop-")));
  t.after(() => fs.rm(staging, { recursive: true, force: true }));
  const calls = [];
  await assert.rejects(
    runStageChecks({
      staging,
      checks: stageValidationChecks({ staging }),
      minFreeBytes: 0,
      env: {},
      runCheck: async (command, args) => {
        calls.push([command, args]);
        throw new Error("preflight failed");
      },
    }),
    /preflight failed/,
  );
  assert.deepEqual(calls, [
    [process.execPath, ["scripts/dev-update-validation.mjs", "--preflight", staging]],
  ]);
  assert.match(
    JSON.parse(await fs.readFile(path.join(staging, "failed-stage.json"), "utf8")).error,
    /preflight failed/,
  );
});

test("full staging preflight precedes every build and retains the later checks", () => {
  const checks = stageValidationChecks({ staging: "/candidate" });
  assert.deepEqual(checks[0], [
    process.execPath,
    ["scripts/dev-update-validation.mjs", "--preflight", "/candidate"],
  ]);
  assert.ok(checks.some(([, args]) => args.includes("build")));
  for (const check of ["typecheck", "lint", "format:check"])
    assert.ok(checks.some(([, args]) => args.includes(check)));
  const install = stageValidationChecks({ staging: "/candidate", installDependencies: true });
  assert.deepEqual(install[0], ["npm", ["ci"]]);
  assert.deepEqual(install[1], checks[0]);
});

function fixture(overrides = {}) {
  const events = [];
  const config = { serverId: "fixture", daemonPort: 19201 };
  let running = false;
  const runtime = {
    ready: async () => {
      events.push("ready");
    },
    exited: Promise.resolve({ code: 0 }),
    requestQuit: async () => {
      events.push("quit");
      running = false;
    },
    stopMetro: async () => {
      events.push("metro-stop");
    },
    ...overrides.runtime,
  };
  return {
    events,
    options: {
      config,
      root: "/isolated/candidate",
      control: "/isolated/control",
      launch: async () => {
        events.push("launch");
        running = true;
        return runtime;
      },
      inspect: async () => {
        events.push("hydrate");
        return { hydrated: true, route: "/h/fixture" };
      },
      readDaemon: async () => (running ? { serverId: "fixture", listen: "127.0.0.1:19201" } : null),
      ...overrides.ports,
    },
  };
}

test("validation environment inherits no credentials, provider state or HOME", () => {
  const env = validationEnvironment("/private/fixture", {
    HOME: "/real/home",
    PATH: "/node/bin",
    OPENAI_API_KEY: "never",
    PASEO_HOME: "/live/home",
    NODE_OPTIONS: "--require secrets",
    GITHUB_TOKEN: "never",
    SSH_AUTH_SOCK: "/ssh",
    EXPO_DEV_URL: "http://live",
  });
  assert.equal(env.HOME, "/private/fixture/os-home");
  assert.equal(env.PATH, "/node/bin");
  for (const name of [
    "OPENAI_API_KEY",
    "PASEO_HOME",
    "NODE_OPTIONS",
    "GITHUB_TOKEN",
    "SSH_AUTH_SOCK",
    "EXPO_DEV_URL",
  ])
    assert.equal(env[name], undefined);
});
test("preflight rejects unsupported Node before touching input or running tests", async () => {
  const reports = [];
  await assert.rejects(
    validationPreflight(
      { root: "/missing", nodeVersion: "18.20.4" },
      {
        report: (value) => reports.push(value),
        runTests: async () => assert.fail("must not run tests"),
      },
    ),
    /Node 22.20/,
  );
  assert.equal(reports[0].classification, "environment");
  assert.equal(reports[0].ok, false);
  for (const version of ["22.20.0", "24.2.0"]) assertPreflightNode(version);
});
test("preflight requires isolation metadata before running the contract", async () => {
  const reports = [];
  await assert.rejects(
    validationPreflight(
      { root: "relative", nodeVersion: "22.20.0" },
      {
        report: (value) => reports.push(value),
        runTests: async () => assert.fail("must not run tests"),
      },
    ),
    /canonical lab/,
  );
  assert.equal(reports[0].classification, "input");
});
test("preflight runs the source contract in an empty HOME and preserves failure status", async (t) => {
  const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "preflight-test-")));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, "lab"),
    protectedRoot = path.join(parent, "protected");
  await fs.mkdir(root);
  await fs.mkdir(protectedRoot);
  await fs.writeFile(
    path.join(root, ".lab-config.json"),
    JSON.stringify({
      role: "development-lab",
      root,
      protectedRoots: [protectedRoot],
      daemonPort: 19201,
      metroPort: 19202,
    }),
  );
  for (const fail of [false, true]) {
    const reports = [];
    let home;
    const work = validationPreflight(
      { root, nodeVersion: "22.20.0" },
      {
        report: (value) => reports.push(value),
        runTests: async (candidate, env) => {
          assert.equal(candidate, root);
          home = env.HOME;
          assert.deepEqual(await fs.readdir(home), []);
          assert.equal(env.PASEO_HOME, undefined);
          assert.equal(env.NODE_OPTIONS, undefined);
          if (fail) throw Object.assign(new Error("contract failed"), { exitCode: 7 });
        },
      },
    );
    if (fail) await assert.rejects(work, (error) => error.exitCode === 7);
    else assert.equal((await work).ok, true);
    assert.equal(reports[0].ok, !fail);
    assert.ok(reports[0].durationMs >= 0);
    if (fail) assert.equal(reports[0].classification, "test");
    await assert.rejects(fs.stat(home), { code: "ENOENT" });
  }
  const reports = [];
  const events = [];
  await assert.rejects(
    validationPreflight(
      { root, nodeVersion: "22.20.0" },
      {
        report: (value) => reports.push(value),
        runTests: (candidate, env) =>
          runPreflightTests(candidate, env, {
            timeoutMs: 5,
            stopTimeoutMs: 5,
            launch: () => ({
              closedAlready: false,
              closed: new Promise(() => {}),
              child: {
                pid: 42,
                kill: (signal) => events.push(signal),
                unref: () => events.push("unref"),
              },
            }),
          }),
      },
    ),
    (error) => error.exitCode === 75 && error.retainedProcesses === true,
  );
  assert.deepEqual(events, ["SIGTERM", "unref"]);
  assert.equal(reports[0].classification, "test");
  assert.equal(reports[0].reason, "timeout");
  assert.equal(reports[0].retainedProcesses, true);
  assert.equal(reports[0].childPid, 42);
  assert.ok((await fs.stat(reports[0].fixture)).isDirectory());
});
test("success requires desktop, daemon and hydrated UI then normal owned cleanup", async () => {
  const f = fixture();
  const result = await validateWithPorts(f.options);
  assert.equal(result.normalQuit, true);
  assert.equal(result.retainedProcesses, false);
  assert.deepEqual(f.events, ["launch", "ready", "hydrate", "quit", "metro-stop"]);
});
test("renderer failure still quits desktop and Metro without forcekill", async () => {
  const f = fixture({
    ports: {
      inspect: async () => {
        throw new Error("renderer failed");
      },
    },
  });
  await assert.rejects(
    validateWithPorts(f.options),
    (error) => error.message.includes("renderer failed") && error.retainedProcesses === false,
  );
  assert.deepEqual(f.events, ["launch", "ready", "quit", "metro-stop"]);
});
test("unhydrated UI cannot pass", async () => {
  const f = fixture({ ports: { inspect: async () => ({ hydrated: false }) } });
  await assert.rejects(validateWithPorts(f.options), /did not hydrate/);
});
test("quit failure reports retained processes while still attempting Metro stop", async () => {
  const f = fixture({
    runtime: {
      requestQuit: async () => {
        throw new Error("quit refused");
      },
    },
    ports: { readDaemon: async () => null },
  });
  await assert.rejects(
    validateWithPorts(f.options),
    (error) => error.retainedProcesses === true && error.message.includes("quit refused"),
  );
  assert.ok(f.events.includes("metro-stop"));
});
test("launch failure reports uncertain retained processes instead of pretending cleanup", async () => {
  const f = fixture({
    ports: {
      launch: async () => {
        throw new Error("launch failed");
      },
    },
  });
  await assert.rejects(validateWithPorts(f.options), (error) => error.retainedProcesses === true);
});
