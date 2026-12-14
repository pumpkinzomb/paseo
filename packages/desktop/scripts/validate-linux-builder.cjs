const { createRequire } = require("node:module");
const { dirname, resolve } = require("node:path");

async function main() {
  const desktop = resolve(__dirname, "..");
  const requireBuilder = createRequire(require.resolve("electron-builder"));
  const lib = dirname(requireBuilder.resolve("app-builder-lib/package.json"));
  const { getConfig, validateConfiguration } = require(resolve(lib, "out/util/config/config.js"));
  const config = await getConfig(desktop, process.argv[2] || "electron-builder.yml", {});
  await validateConfiguration(config, { isEnabled: false });
  if (config.rpm?.packageName !== "paseo" || config.deb?.packageName !== "paseo") {
    throw new Error("Expected paseo as the RPM and DEB package identifier");
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
