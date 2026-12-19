const path = require("node:path");
const { mkdir, chmod } = require("node:fs/promises");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { compileArguments, nativeSwiftCompiler, nativeLipo } = require("./google-keychain");
const exec = promisify(execFile);
async function buildMaintenanceRenameHelper({ appOutDir, arch, bundleName = "Paseo" }) {
  if (process.platform !== "darwin" || !["arm64", "x64"].includes(arch))
    throw Error("Maintenance exclusive rename requires a supported macOS architecture");
  for (const name of [
    "maintenance-rename",
    "delegated-workspace-edit",
    "installed-daemon",
    "calendar-brief",
    "window-assist",
  ]) {
    await buildNativeHelper(appOutDir, arch, bundleName, name);
  }
}

async function buildNativeHelper(appOutDir, arch, bundleName, name) {
  const output = path.join(appOutDir, `${bundleName}.app/Contents/Helpers/paseo-${name}`);
  await mkdir(path.dirname(output), { recursive: true });
  await exec(
    nativeSwiftCompiler(),
    [
      ...compileArguments(path.join(__dirname, `../native/${name}.swift`), output, arch),
      "-module-cache-path",
      path.join(appOutDir, ".maintenance-swift-cache"),
    ],
    { timeout: 120000 },
  );
  const architecture = (
    await exec(nativeLipo(), ["-archs", output], { timeout: 10000 })
  ).stdout.trim();
  if (architecture !== { arm64: "arm64", x64: "x86_64" }[arch])
    throw Error("Unexpected maintenance helper architecture");
  await chmod(output, 0o755);
  return output;
}
module.exports = { buildMaintenanceRenameHelper };
