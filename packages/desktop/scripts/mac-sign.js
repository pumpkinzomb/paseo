const { createRequire } = require("node:module");
const path = require("node:path");
const fs = require("node:fs");

// These assets are sealed by the containing bundle. Never skip code based on its name.
const resourceHeaders = new Map([
  [".png", "89504e470d0a1a0a"],
  [".woff2", "774f4632"],
  [".icns", "69636e73"],
  [".ico", "00000100"],
  [".pak", "05000000"],
]);
function resourceFilter(opts) {
  const contents = path.resolve(opts.app, "Contents");
  const explicit = new Set((opts.binaries ?? []).map((file) => path.resolve(file)));
  return (file) => {
    const header = resourceHeaders.get(path.extname(file).toLowerCase());
    if (!header || explicit.has(path.resolve(file))) return false;
    const relative = path.relative(contents, file);
    if (
      !relative.startsWith("Resources/") &&
      !/^Frameworks\/Electron Framework\.framework\/(?:Versions\/[^/]+\/)?Resources\//.test(
        relative,
      )
    )
      return false;
    if (
      relative
        .split("/")
        .some(
          (part) =>
            /\.(app|framework|xpc|bundle|plugin)$/i.test(part) &&
            part !== "Electron Framework.framework",
        )
    )
      return false;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.mode & 0o111) return false;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const data = Buffer.alloc(header.length / 2);
      return (
        fs.readSync(fd, data, 0, data.length, 0) === data.length && data.toString("hex") === header
      );
    } finally {
      fs.closeSync(fd);
    }
  };
}

// The bundled osx-sign normalizes a single callback but drops array inputs.
function signingIgnore(opts) {
  const rules = [opts.ignore ?? []].flat();
  const asset = resourceFilter(opts);
  return (file) =>
    rules.some((rule) => (typeof rule === "function" ? rule(file) : Boolean(file.match(rule)))) ||
    asset(file);
}

const PLUGIN_HELPER_ENTITLEMENTS_PATH = path.resolve(
  __dirname,
  "..",
  "build",
  "entitlements.mac.plugin.plist",
);

const SIGN_RETRY_ATTEMPTS = 4;
const SIGN_RETRY_BASE_DELAY_MS = 5_000;

function isPluginHelperPath(filePath, appPath) {
  const resolvedAppPath = path.resolve(appPath);
  const resolvedFilePath = path.resolve(filePath);
  const relativePath = path.relative(resolvedAppPath, resolvedFilePath);
  const normalizedRelative = relativePath.split(path.sep).join("/");
  const appName = path.basename(resolvedAppPath, ".app");
  const pluginHelperBundle = path.posix.join(
    "Contents",
    "Frameworks",
    `${appName} Helper (Plugin).app`,
  );

  return (
    normalizedRelative === pluginHelperBundle ||
    normalizedRelative.startsWith(`${pluginHelperBundle}/`)
  );
}

function resolveDefaultSignAsync() {
  const electronBuilderPkg = require.resolve("electron-builder/package.json");
  const appBuilderPkg = createRequire(electronBuilderPkg).resolve("app-builder-lib/package.json");
  return createRequire(appBuilderPkg)("@electron/osx-sign").signAsync;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createMacSigner(deps = {}) {
  const getSignAsync = () => deps.signAsync ?? resolveDefaultSignAsync();
  const delay = deps.sleep ?? sleep;
  const maxAttempts = deps.maxAttempts ?? SIGN_RETRY_ATTEMPTS;
  const baseDelayMs = deps.baseDelayMs ?? SIGN_RETRY_BASE_DELAY_MS;
  const pluginEntitlementsPath = deps.pluginEntitlementsPath ?? PLUGIN_HELPER_ENTITLEMENTS_PATH;

  return async function signMacApp(opts) {
    const signOptions =
      opts.platform === "mas"
        ? opts
        : {
            ...opts,
            ignore: signingIgnore(opts),
            optionsForFile: (filePath) => {
              const base = opts.optionsForFile ? opts.optionsForFile(filePath) : {};
              if (
                path.resolve(filePath) ===
                path.resolve(opts.app, "Contents/Helpers/paseo-calendar-brief")
              ) {
                return {
                  ...base,
                  entitlements: path.resolve(
                    __dirname,
                    "../native/entitlements.mac.calendar.plist",
                  ),
                };
              }
              if (!isPluginHelperPath(filePath, opts.app)) {
                return base;
              }
              return {
                ...base,
                entitlements: pluginEntitlementsPath,
              };
            },
          };

    const signAsync = getSignAsync();
    for (let attempt = 1; ; attempt++) {
      try {
        return await signAsync(signOptions);
      } catch (error) {
        if (attempt >= maxAttempts) {
          throw error;
        }
        await delay(baseDelayMs * attempt);
      }
    }
  };
}

const signMacApp = createMacSigner();

module.exports = signMacApp;
module.exports.default = signMacApp;
module.exports.sign = signMacApp;
module.exports.createMacSigner = createMacSigner;
module.exports.PLUGIN_HELPER_ENTITLEMENTS_PATH = PLUGIN_HELPER_ENTITLEMENTS_PATH;
