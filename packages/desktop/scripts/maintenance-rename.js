const path = require("node:path");
const { mkdir, chmod } = require("node:fs/promises");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { compileArguments } = require("./google-keychain");
const exec = promisify(execFile);
async function buildMaintenanceRenameHelper({ appOutDir, arch, bundleName = "Paseo" }) {
  if (process.platform !== "darwin" || !["arm64", "x64"].includes(arch))
    throw Error("Maintenance exclusive rename requires a supported macOS architecture");
  const output = path.join(appOutDir, `${bundleName}.app/Contents/Helpers/paseo-maintenance-rename`);
  await mkdir(path.dirname(output), { recursive: true });
  await exec(
    "/usr/bin/swiftc",
    [
      ...compileArguments(path.join(__dirname, "../native/maintenance-rename.swift"), output, arch),
      "-module-cache-path",
      path.join(appOutDir, ".maintenance-swift-cache"),
    ],
    { timeout: 120000 },
  );
  const architecture = (
    await exec("/usr/bin/lipo", ["-archs", output], { timeout: 10000 })
  ).stdout.trim();
  if (architecture !== { arm64: "arm64", x64: "x86_64" }[arch])
    throw Error("Unexpected maintenance helper architecture");
  await chmod(output, 0o755);
  return output;
}
module.exports = { buildMaintenanceRenameHelper };
