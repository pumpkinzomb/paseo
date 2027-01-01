const path = require("node:path");
const { displayName } = require("../src/product-identity.json");
const { execFileSync } = require("node:child_process");
const { mkdir, chmod, mkdtemp, writeFile, rm } = require("node:fs/promises");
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
  const args = [
    ...compileArguments(path.join(__dirname, `../native/${name}.swift`), output, arch),
    "-module-cache-path",
    path.join(appOutDir, ".maintenance-swift-cache"),
  ];
  // macOS can attribute a permission request to the standalone helper.
  // Keep its signing identifier stable even when it runs outside the UI.
  const temp =
    name === "window-assist" ? await mkdtemp(path.join(appOutDir, ".window-info-")) : null;
  try {
    if (temp) {
      const info = path.join(temp, "Info.plist");
      const executable = path.basename(output);
      const input = JSON.stringify({
        CFBundleIdentifier: executable,
        CFBundleExecutable: executable,
        CFBundleDisplayName: displayName,
        CFBundleName: displayName,
      });
      await writeFile(
        info,
        execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], {
          input,
        }),
      );
      for (const arg of ["-sectcreate", "__TEXT", "__info_plist", info]) args.push("-Xlinker", arg);
    }
    await exec(nativeSwiftCompiler(), args, { timeout: 120000 });
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true });
  }
  const architecture = (
    await exec(nativeLipo(), ["-archs", output], { timeout: 10000 })
  ).stdout.trim();
  if (architecture !== { arm64: "arm64", x64: "x86_64" }[arch])
    throw Error("Unexpected maintenance helper architecture");
  await chmod(output, 0o755);
  return output;
}
module.exports = { buildMaintenanceRenameHelper, buildNativeHelper };
