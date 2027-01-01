const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");
const exec = promisify(require("node:child_process").execFile);

const files = [
  ...[
    "worker.mjs",
    "model_quantized.onnx",
    "tokenizer.json",
    "tokenizer_config.json",
    "cross/model_qint8_arm64.onnx",
    "ort-wasm-simd-threaded.wasm",
    "ort-wasm-simd-threaded.mjs",
  ].map((name) => "Resources/local-memory/" + name),
  ...["terminal/ghostty-vt", "terminal-worker"].flatMap((folder) =>
    ["ghostty-vt.wasm", "ghostty-callbacks.wasm"].map(
      (file) =>
        "Resources/app.asar.unpacked/node_modules/@getpaseo/server/dist/server/" +
        folder +
        "/wasm/" +
        file,
    ),
  ),
  "Resources/app.asar",
  "Resources/app-dist/index.html",
  "Resources/app.asar.unpacked/dist/daemon/node-entrypoint-runner.js",
  "Resources/neko-dependencies.cjs",
];
const executables = [
  "MacOS/Neko Agent",
  "Resources/bin/paseo",
  "Resources/bin/agent/docker",
  ...[
    "calendar-brief",
    "delegated-workspace-edit",
    "google-keychain",
    "installed-daemon",
    "maintenance-rename",
    "window-assist",
  ].map((name) => "Helpers/paseo-" + name),
];
const required = [...files, ...executables];

function checkBundle(bundle) {
  for (const name of required) {
    const file = path.join(bundle, "Contents", name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !stat.size) throw Error("Invalid packaged dependency: " + name);
    if (executables.includes(name)) fs.accessSync(file, fs.constants.X_OK);
  }
}

// Inspect the approved archive without running code from it or unpacking a second app.
async function checkArchive(file) {
  const { stdout } = await exec("/usr/bin/unzip", ["-Z", "-l", file], {
    timeout: 30000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const entries = new Set();
  for (const line of stdout.split("\n")) {
    const match = /^(-\S+)\s+\S+\s+\S+\s+(\d+)\s+.*?\sNeko Agent\.app\/Contents\/(.+)$/.exec(line);
    if (!match) continue;
    const [, mode, size, name] = match;
    if (!required.includes(name)) continue;
    if (entries.has(name) || Number(size) < 1 || (executables.includes(name) && mode[3] !== "x"))
      throw Error("Invalid archived dependency: " + name);
    entries.add(name);
  }
  for (const name of required)
    if (!entries.has(name)) throw Error("Missing archived dependency: " + name);
}

async function prepareHost() {
  const { ensureObscura } = require("../../server/src/server/browser-tools/obscura.ts");
  return { obscura: await ensureObscura() };
}
module.exports = { checkBundle, checkArchive, prepareHost, required, executables };
if (require.main === module) {
  checkBundle(path.resolve(__dirname, "../.."));
  prepareHost()
    .then((status) => console.log(JSON.stringify(status)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
