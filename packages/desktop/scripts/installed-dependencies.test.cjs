const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const {
  required,
  executables,
  checkBundle,
  checkArchive,
} = require("./installed-dependencies.cjs");
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neko-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, "Neko Agent.app");
  const file = (name) => path.join(app, "Contents", name);
  for (const name of required) {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), "fixture", { mode: executables.includes(name) ? 0o700 : 0o600 });
  }
  const zip = () => {
    execFileSync("/usr/bin/zip", ["-qr", "candidate.zip", "Neko Agent.app"], { cwd: dir });
    return path.join(dir, "candidate.zip");
  };
  return { dir, app, file, zip };
}
test("the same resources are required in the signed app and Squirrel archive", async (t) => {
  const { app, file, zip } = setup(t);
  checkBundle(app);
  await checkArchive(zip());
  fs.truncateSync(file(required[0]));
  assert.throws(() => checkBundle(app), /dependency/);
  await assert.rejects(checkArchive(zip()), /dependency/);
});
test("missing helper, non-executable CLI and symlink cannot pass", (t) => {
  const { app, file } = setup(t);
  fs.chmodSync(file(executables[0]), 0o600);
  assert.throws(() => checkBundle(app));
  fs.chmodSync(file(executables[0]), 0o700);
  const helper = file("Resources/neko-dependencies.cjs");
  fs.unlinkSync(helper);
  assert.throws(() => checkBundle(app));
  fs.symlinkSync(file(required[0]), helper);
  assert.throws(() => checkBundle(app));
});
test("standalone helper loads offline and rejects a damaged engine archive without publishing it", async (t) => {
  const { dir, file } = setup(t);
  const esbuild = require(
    require.resolve("esbuild", { paths: [path.join(__dirname, "../../server")] }),
  );
  const helper = file("Resources/neko-dependencies.cjs");
  await esbuild.build({
    entryPoints: [path.join(__dirname, "installed-dependencies.cjs")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: helper,
  });
  const engine = path.join(dir, "engine.cjs");
  await esbuild.build({
    entryPoints: [path.join(__dirname, "../../server/src/server/browser-tools/obscura.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: engine,
  });
  const dest = path.join(dir, "dest");
  await assert.rejects(require(engine).provisionObscura(dest, helper), /checksum/);
  assert.deepEqual(fs.readdirSync(dest), []);
  assert.equal(typeof require(helper).prepareHost, "function");
  fs.unlinkSync(file(required[0]));
  assert.throws(() => execFileSync(process.execPath, [helper], { stdio: "pipe" }), /local-memory/);
});

test("Mac mini verifies signature, then dependencies, then idle state before shutdown", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "../../../scripts/signing/apply-mini.sh"),
    "utf8",
  );
  const steps = [
    "codesign --verify",
    "neko-dependencies.cjs",
    "before-sessions.json",
    "daemon stop",
    "renameatx_np",
  ];
  let last = -1;
  for (const step of steps) {
    const pos = source.indexOf(step);
    assert.ok(pos > last, step);
    last = pos;
  }
});

test("both terminal engines need the VT module and the callback trampoline before restart", async (t) => {
  const wasm = required.filter((name) => name.includes("/wasm/"));
  assert.equal(wasm.length, 4);
  for (const name of wasm) {
    const { app, file, zip } = setup(t);
    fs.truncateSync(file(name));
    assert.throws(() => checkBundle(app), /dependency/);
    await assert.rejects(checkArchive(zip()), /dependency/);
    fs.writeFileSync(file(name), "fixture");
  }
});
