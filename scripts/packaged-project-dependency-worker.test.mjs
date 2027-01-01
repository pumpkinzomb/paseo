// Opt-in packaged Electron Helper test. Only the isolated dependency worker runs;
// neither the actual application nor any daemon/sessions are opened.
import identity from "../packages/desktop/src/product-identity.json" with { type: "json" };
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { manifestDigest, scanRelease } from "./dev-update-store.mjs";
import { prepareProjectDependencies } from "./project-dependency-preparation.mjs";

const app = process.env.PASEO_TEST_SIGNED_APP;
const mode = process.env.PASEO_TEST_PROJECT_WORKER ?? "packaged";
const eligible = process.platform === "darwin" && Boolean(app);
const testOptions = { skip: !eligible, timeout: 120000 };
const serverDist = "node_modules/@getpaseo/server/dist";
const workerRelative = "scripts/managed-dependencies/project-dependency-preparation.mjs";
const prefix = "paseo-packaged-worker-";

test("default task placement does not exempt other host protection paths", async (t) => {
  const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), prefix));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const contextDirectory = path.join(home, "dependency-preparations");
  await fs.mkdir(contextDirectory, { mode: 0o700 });
  for (const [index, [parts, protectWorkspaceParent]] of [
    [["projects", "test", "task"], false],
    [["worktrees", "test", "task"], true],
  ].entries()) {
    const root = path.join(home, ...parts);
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(root);
    const preparationId = `fixture-${index}`;
    const file = path.join(contextDirectory, preparationId + ".json");
    await fs.writeFile(
      file,
      JSON.stringify({
        preparation: { preparationId, root, rootDev: stat.dev, rootIno: stat.ino },
        recipe: { donor: { id: "fixture" } },
        protectedRoots: protectWorkspaceParent ? [home, path.dirname(root)] : [home],
      }),
      { mode: 0o600 },
    );
    await assert.rejects(prepareProjectDependencies(file), /Task overlaps protected host data/);
    assert.deepEqual(await fs.readdir(root), []);
  }
});

function signedAppPaths() {
  assert.ok(
    ["packaged", "source", "expect-old-enotdir"].includes(mode),
    "Use packaged, source, or expect-old-enotdir test mode",
  );
  assert.equal(path.resolve(app), app);
  assert.equal(realpathSync(app), app);
  const name = identity.displayName;
  assert.equal(path.basename(app), name + ".app");
  const contents = path.join(app, "Contents");
  const resources = path.join(contents, "Resources");
  const archive = path.join(resources, "app.asar");
  assert.equal(realpathSync(archive), archive);
  const helper = path.join(contents, `Frameworks/${name} Helper.app/Contents/MacOS/${name} Helper`);
  assert.equal(realpathSync(helper), helper);
  const worker =
    mode === "source"
      ? fileURLToPath(new URL("./project-dependency-preparation.mjs", import.meta.url))
      : path.join(archive, serverDist, workerRelative);
  return {
    helper,
    worker,
    resources,
    oldProtected: path.join(archive, serverDist, "server") + path.sep,
  };
}

function toolEnvironment(home) {
  return {
    ELECTRON_RUN_AS_NODE: "1",
    HOME: home,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: "en_US.UTF-8",
  };
}

function callWorker(paths, home, context) {
  return new Promise((resolve, reject) => {
    const replies = [];
    let stderr = "";
    const child = fork(paths.worker, [context], {
      execPath: paths.helper,
      execArgv: [],
      cwd: home,
      env: toolEnvironment(home),
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    child.on("message", (message) => replies.push(message));
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    const timer = setTimeout(() => child.kill("SIGTERM"), 45000);
    child.once("error", reject);
    child.once("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, replies, stderr });
    });
  });
}

async function makeFixture(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), prefix));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, "empty-home");
  const source = path.join(root, "source");
  const task = path.join(root, "task");
  const releases = path.join(root, "releases");
  const donor = path.join(releases, "fixture");
  for (const destination of [home, source, path.join(donor, "node_modules/required-dep")])
    await fs.mkdir(destination, { recursive: true, mode: 0o700 });
  const files = {
    "package.json": '{"name":"worker-fixture","version":"1.0.0"}\n',
    "package-lock.json":
      '{"name":"worker-fixture","version":"1.0.0","lockfileVersion":3,"packages":{}}\n',
    ".gitignore": "node_modules/\n.lab/\n.managed-dependencies.json\n",
  };
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(source, name), content);
    await fs.writeFile(path.join(donor, name), content);
  }
  const git = (...args) =>
    execFileSync(
      "/usr/bin/git",
      [
        "-C",
        source,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { env: toolEnvironment(home), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  git("init", "-b", "main");
  git("add", "package.json", "package-lock.json", ".gitignore");
  git("commit", "-m", "Fixture source");
  git("worktree", "add", "-b", "task-worker-fixture", task, "HEAD");
  const sourceRevision = git("rev-parse", "HEAD");
  const donorPayload = path.join(donor, "node_modules", "required-dep", "index.js");
  await fs.writeFile(donorPayload, "module.exports = 'sealed local dependency';\n");
  const manifest = {
    schemaVersion: 1,
    id: "fixture",
    sourceRevision,
    stateCompatibility: "preserve",
    entries: await scanRelease(donor),
  };
  await fs.writeFile(path.join(donor, "release.json"), JSON.stringify(manifest));
  const stat = await fs.lstat(task);
  const preparation = {
    root: task,
    rootDev: stat.dev,
    rootIno: stat.ino,
    sourceRoot: source,
    preparationId: "bd391785-eb96-4c9a-86d0-ce0dc54c21e8",
    generation: 1,
  };
  const recipe = { releases, donor: { id: "fixture", digest: manifestDigest(manifest) } };
  async function writeContext(name, value) {
    const file = path.join(root, name + ".json");
    await fs.writeFile(file, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    return file;
  }
  return {
    home,
    preparation,
    recipe,
    task,
    donorPayload,
    releases,
    writeContext,
    receipt: path.join(task, ".managed-dependencies.json"),
  };
}

function codes(workerResult) {
  return workerResult.replies
    .filter((message) => message.type === "dependency-failure")
    .map((message) => message.code);
}

async function provePhysicalPreparation(f, workerResult) {
  assert.equal(workerResult.status, 0, JSON.stringify(codes(workerResult)));
  assert.equal(workerResult.signal, null);
  const states = workerResult.replies
    .filter((message) => message.type === "dependency-writer")
    .map((message) => message.state);
  const kernelFence = path.join(
    f.task,
    ".lab",
    "dependency-writer-fences-v1",
    f.preparation.preparationId + ".json",
  );
  const physicalKernel = await fs.lstat(kernelFence).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (mode === "source") assert.ok(physicalKernel?.isFile());
  assert.deepEqual(
    states,
    physicalKernel ? ["starting", "closed", "starting", "closed"] : ["starting", "closed"],
  );
  const receipt = JSON.parse(await fs.readFile(f.receipt, "utf8"));
  assert.equal(receipt.root, f.task);
  assert.equal(receipt.preparationId, f.preparation.preparationId);
  assert.equal(receipt.generation, f.preparation.generation);
  assert.deepEqual(receipt.donor, f.recipe.donor);
  assert.equal((await fs.lstat(f.receipt)).mode & 0o777, 0o600);
  const payload = path.join(f.task, "node_modules", "required-dep", "index.js");
  const [source, target] = await Promise.all([fs.lstat(f.donorPayload), fs.lstat(payload)]);
  assert.notEqual(`${source.dev}:${source.ino}`, `${target.dev}:${target.ino}`);
  assert.equal(target.nlink, 1);
  assert.equal(await fs.readFile(payload, "utf8"), await fs.readFile(f.donorPayload, "utf8"));
  await assert.rejects(fs.lstat(path.join(f.task, ".managed-dependency-setup.lock")), {
    code: "ENOENT",
  });
}

test(
  "signed Helper loads the automatic donor from app.asar",
  {
    ...testOptions,
    skip: !eligible || mode !== "packaged",
  },
  async (t) => {
    const { helper, worker } = signedAppPaths();
    const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), prefix));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const entry = path.join(path.dirname(worker), "automatic-project-dependency-donor.mjs");
    execFileSync(
      helper,
      [
        "-e",
        'import(process.argv[1]).then(m=>require("node:assert/strict").equal(typeof m.automaticProjectDependencyDonor,"function")).catch(e=>{console.error(e);process.exitCode=1})',
        entry,
      ],
      { cwd: home, env: toolEnvironment(home), timeout: 15000, stdio: "pipe" },
    );
  },
);

test(
  "exact signed Electron Helper accepts its own old virtual ASAR protection without weakening physical preparation",
  testOptions,
  async (t) => {
    const paths = signedAppPaths();
    const f = await makeFixture(t);
    const context = await f.writeContext("real-old-asar-protection", {
      preparation: f.preparation,
      recipe: f.recipe,
      protectedRoots: [f.releases, paths.oldProtected],
    });
    // Confirm the Help executable is in Node-only mode and the physical symptom
    // on this exact signed runtime, independently of either worker's code.
    const probe = execFileSync(
      paths.helper,
      [
        "-e",
        `
    const fs=require("node:fs");
    process.noAsar=true;
    let code;
    try {fs.realpathSync(process.argv[1]);}catch(error){code=error.code}
    console.log(JSON.stringify({code,resourcesPath:process.resourcesPath}));
  `,
        paths.oldProtected,
      ],
      { env: toolEnvironment(f.home), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    assert.deepEqual(JSON.parse(probe), { code: "ENOTDIR", resourcesPath: paths.resources });
    const result = await callWorker(paths, f.home, context);
    if (mode === "expect-old-enotdir") {
      assert.equal(result.status, 1);
      assert.deepEqual(codes(result), ["task_path"]);
      assert.ok(!result.replies.some((message) => message.type === "dependency-writer"));
      await assert.rejects(fs.lstat(f.receipt), { code: "ENOENT" });
      return;
    }
    await provePhysicalPreparation(f, result);
    // A durable retry must accept the already-issued exact context unchanged.
    const retry = await callWorker(paths, f.home, context);
    assert.equal(retry.status, 0, JSON.stringify(codes(retry)));
    assert.ok(!retry.replies.some((message) => message.type === "dependency-writer"));
  },
);

test(
  "real Electron Helper rejects protected overlap and a malformed/unowned ASAR protection before cloning",
  {
    ...testOptions,
    skip: !eligible || mode === "expect-old-enotdir",
  },
  async (t) => {
    const paths = signedAppPaths();
    const f = await makeFixture(t);
    const bad = [
      f.task,
      path.join(paths.resources, "app.asar-sibling", serverDist, "server"),
      path.join(paths.resources, "app.asar", "node_modules/@getpaseo/server/dist") +
        "/../dist/server/",
      path.join(paths.resources, "app.asar", serverDist, "other"),
    ];
    for (const [index, value] of bad.entries()) {
      const context = await f.writeContext(`unsafe-${index}`, {
        preparation: f.preparation,
        recipe: f.recipe,
        protectedRoots: [f.releases, value],
      });
      const result = await callWorker(paths, f.home, context);
      assert.equal(result.status, 1);
      assert.deepEqual(codes(result), [index === 0 ? "task_path" : "protected_path_unavailable"]);
      assert.ok(!result.replies.some((message) => message.type === "dependency-writer"));
      await assert.rejects(fs.lstat(f.receipt), { code: "ENOENT" });
      await assert.rejects(fs.lstat(path.join(f.task, "node_modules")), { code: "ENOENT" });
    }
  },
);
