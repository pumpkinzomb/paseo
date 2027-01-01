import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const requireFromTest = createRequire(import.meta.url);

function parseBooleanEntitlementKeys(plistPath: string): string[] {
  const xml = readFileSync(plistPath, "utf8");
  const keys: string[] = [];
  const pattern = /<key>([^<]+)<\/key>\s*<(true|false)\/>/g;
  for (const match of xml.matchAll(pattern)) {
    if (match[2] === "true") {
      keys.push(match[1]!);
    }
  }
  return keys.sort();
}

function writeExecutable(filePath: string, contents: string): void {
  writeFileSync(filePath, contents, "utf8");
  chmodSync(filePath, 0o755);
}

function createFakeMacBundle(options: {
  includePluginHelper: boolean;
  includeGenericHelper?: boolean;
}): {
  root: string;
  shimPath: string;
} {
  const root = mkdtempSync(join(tmpdir(), "paseo-cli-shim-test-"));
  const appPath = join(root, "Neko Agent.app");
  const contentsPath = join(appPath, "Contents");
  const resourcesPath = join(contentsPath, "Resources");
  const shimPath = join(resourcesPath, "bin", "paseo");
  const mainPath = join(contentsPath, "MacOS", "Neko Agent");
  const genericHelperPath = join(
    contentsPath,
    "Frameworks",
    "Neko Agent Helper.app",
    "Contents",
    "MacOS",
    "Neko Agent Helper",
  );
  const pluginHelperPath = join(
    contentsPath,
    "Frameworks",
    "Neko Agent Helper (Plugin).app",
    "Contents",
    "MacOS",
    "Neko Agent Helper (Plugin)",
  );

  mkdirSync(dirname(shimPath), { recursive: true });
  mkdirSync(dirname(mainPath), { recursive: true });
  copyFileSync(join(packageRoot, "bin", "paseo"), shimPath);
  chmodSync(shimPath, 0o755);

  writeExecutable(mainPath, "#!/bin/sh\necho main-executable\n");

  if (options.includeGenericHelper) {
    mkdirSync(dirname(genericHelperPath), { recursive: true });
    writeExecutable(genericHelperPath, "#!/bin/sh\necho generic-helper-executable\n");
  }

  if (options.includePluginHelper) {
    mkdirSync(dirname(pluginHelperPath), { recursive: true });
    writeExecutable(
      pluginHelperPath,
      [
        "#!/bin/sh",
        'printf "plugin-helper env=%s/%s cli=%s\\n" "$ELECTRON_RUN_AS_NODE" "$PASEO_NODE_ENV" "$PASEO_CLI"',
        'printf "args=%s\\n" "$*"',
        "",
      ].join("\n"),
    );
  }

  return { root, shimPath };
}

describe("desktop packaging", () => {
  it("uses an Electron runtime whose Squirrel handoff explicitly wakes ShipIt", () => {
    const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      devDependencies?: Record<string, string>;
    };
    const electronVersion = pkg.devDependencies?.electron ?? "0.0.0";
    const electronMajor = Number(electronVersion.split(".")[0]);

    expect(electronMajor).toBeGreaterThanOrEqual(44);
  });

  it("requires macOS 13 or newer in the packaged application", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain('minimumSystemVersion: "13.0.0"');
  });

  it("unpacks server zsh shell integration files for external shells", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain(
      "node_modules/@getpaseo/server/dist/server/terminal/shell-integration/**/*",
    );
    expect(config).not.toContain(
      "node_modules/@getpaseo/server/dist/src/terminal/shell-integration/**/*",
    );
  });

  it("excludes package debug/source files from the packaged app", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain("!**/*.map");
    expect(config).toContain("!node_modules/@getpaseo/*/src/**");
    expect(config).toContain("!node_modules/@getpaseo/**/*.test.*");
    expect(config).toContain("!node_modules/@getpaseo/**/*.spec.*");
  });

  it("excludes the bundled daemon web UI from the packaged app", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain("!node_modules/@getpaseo/server/dist/server/web-ui/**");
  });

  it("uses the server skill catalog without a duplicate desktop resource", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");
    const serverPackage = readFileSync(join(packageRoot, "..", "server", "package.json"), "utf8");
    const runtimeTrace = readFileSync(
      join(packageRoot, "..", "..", "scripts", "trace-daemon.mjs"),
      "utf8",
    );

    expect(config).not.toContain("from: ../../skills");
    expect(serverPackage).toContain("fs.rmSync('dist/server/skills',{recursive:true,force:true})");
    expect(serverPackage).toContain("fs.cpSync('../../skills','dist/server/skills'");
    expect(runtimeTrace).toContain('"packages/server/dist/server/skills/**"');
  });

  it("registers Paseo agent links with the operating system", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain("name: Neko Agent link");
    expect(config).toContain("- paseo");
  });

  // electron-builder packs production dependencies declared in package.json into
  // app.asar. Runtime code in runtime-paths.ts and bin/paseo dynamically resolves
  // these workspace packages by string, so static analysis (TypeScript, Knip) cannot
  // see the link. If a runtime-required workspace dep is dropped from
  // dependencies, the build still succeeds but ships a broken bundle. This
  // assertion is the safety net.
  it("declares all workspace packages required at runtime", () => {
    const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const deps = pkg.dependencies ?? {};

    for (const required of [
      "@getpaseo/cli",
      "@getpaseo/client",
      "@getpaseo/protocol",
      "@getpaseo/server",
    ]) {
      expect(deps[required], `${required} must link to the workspace`).toBe("workspace:*");
    }
  });

  it("launches the packaged macOS CLI through Helper (Plugin) instead of the main app or generic Helper", () => {
    if (process.platform === "win32") return;

    const bundle = createFakeMacBundle({
      includePluginHelper: true,
      includeGenericHelper: true,
    });
    try {
      const result = spawnSync(bundle.shimPath, ["--version"], {
        encoding: "utf8",
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`plugin-helper env=1/production cli=${bundle.shimPath}`);
      expect(result.stdout).toContain("node-entrypoint-runner.js");
      expect(result.stdout).toContain("node-script");
      expect(result.stdout).toContain("@getpaseo/cli/dist/index.js");
      expect(result.stdout).toContain("--version");
      expect(result.stdout).not.toContain("main-executable");
      expect(result.stdout).not.toContain("generic-helper-executable");
    } finally {
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it("fails packaged macOS CLI startup when Helper (Plugin) is missing", () => {
    if (process.platform === "win32") return;

    const bundle = createFakeMacBundle({
      includePluginHelper: false,
      includeGenericHelper: true,
    });
    try {
      const result = spawnSync(bundle.shimPath, ["--version"], {
        encoding: "utf8",
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Bundled Neko Agent Helper (Plugin) executable not found");
      expect(result.stdout).not.toContain("main-executable");
      expect(result.stdout).not.toContain("generic-helper-executable");
    } finally {
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it("scopes macOS disable-library-validation to Helper (Plugin) while keeping main app and other helpers library-validated", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");
    expect(config).toContain("hardenedRuntime: true");
    expect(config).toContain("sign: ./scripts/mac-sign.js");
    expect(config).toContain("entitlements: build/entitlements.mac.plist");
    expect(config).toContain("entitlementsInherit: build/entitlements.mac.inherit.plist");

    const appEntitlements = parseBooleanEntitlementKeys(
      join(packageRoot, "build", "entitlements.mac.plist"),
    );
    const inheritEntitlements = parseBooleanEntitlementKeys(
      join(packageRoot, "build", "entitlements.mac.inherit.plist"),
    );
    const pluginEntitlements = parseBooleanEntitlementKeys(
      join(packageRoot, "build", "entitlements.mac.plugin.plist"),
    );

    expect(
      parseBooleanEntitlementKeys(join(packageRoot, "native", "entitlements.mac.calendar.plist")),
    ).toEqual(["com.apple.security.personal-information.calendars"]);
    const signer = readFileSync(join(packageRoot, "scripts", "mac-sign.js"), "utf8");
    expect(signer).toContain("Contents/Helpers/paseo-calendar-brief");
    expect(signer).toContain("native/entitlements.mac.calendar.plist");
    expect(config).toContain("NSCalendarsFullAccessUsageDescription");
    expect(appEntitlements).toEqual([
      "com.apple.security.automation.apple-events",
      "com.apple.security.cs.allow-jit",
      "com.apple.security.device.audio-input",
      "com.apple.security.personal-information.calendars",
    ]);
    expect(appEntitlements).not.toContain("com.apple.security.cs.disable-library-validation");
    expect(appEntitlements).not.toContain("com.apple.security.cs.allow-unsigned-executable-memory");

    expect(inheritEntitlements).toEqual(["com.apple.security.cs.allow-jit"]);
    expect(inheritEntitlements).not.toContain("com.apple.security.cs.disable-library-validation");
    expect(inheritEntitlements).not.toContain("com.apple.security.device.audio-input");

    expect(pluginEntitlements).toEqual([
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.allow-unsigned-executable-memory",
      "com.apple.security.cs.disable-library-validation",
    ]);
    for (const key of pluginEntitlements) {
      expect(key).not.toMatch(/^com\.apple\.security\.(device|personal-information|automation)\./);
    }
  });

  it("leaves known resource data to the bundle seal while preserving code and explicit signing", async () => {
    const app = mkdtempSync(join(tmpdir(), "neko-sign-"));
    try {
      const dir = join(app, "Contents", "Resources");
      mkdirSync(dir, { recursive: true });
      const png = join(dir, "icon.png");
      const data = Buffer.from("89504e470d0a1a0a", "hex");
      writeFileSync(png, data);
      const explicit = join(dir, "explicit.png");
      writeFileSync(explicit, data);
      const pak = join(
        app,
        "Contents",
        "Frameworks",
        "Electron Framework.framework",
        "Versions",
        "A",
        "Resources",
        "locale.pak",
      );
      mkdirSync(dirname(pak), { recursive: true });
      writeFileSync(pak, Buffer.from("05000000", "hex"));
      const { createMacSigner } = requireFromTest(join(packageRoot, "scripts", "mac-sign.js"));
      const oldRule = /original/;
      await createMacSigner({
        maxAttempts: 1,
        signAsync: async ({ ignore }: { ignore: (file: string) => boolean }) => {
          expect(ignore("original")).toBe(true);
          const skip = ignore;
          expect(skip(png)).toBe(true);
          expect(skip(pak)).toBe(true);
          expect(skip(explicit)).toBe(false);
          expect(skip(join(dir, "app.asar"))).toBe(false);
          expect(skip(join(app, "Contents", "MacOS", "binary.png"))).toBe(false);
          chmodSync(png, 0o755);
          expect(skip(png)).toBe(false);
          chmodSync(png, 0o644);
          writeFileSync(png, Buffer.from("cffaedfe00000000", "hex"));
          expect(skip(png)).toBe(false);
        },
      })({ app, platform: "darwin", ignore: oldRule, binaries: [explicit] });
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });

  it("overrides only Helper (Plugin) entitlements through the mac.sign entry point while preserving electron-builder defaults", async () => {
    interface MacSignOptions {
      app: string;
      platform: string;
      optionsForFile?: (filePath: string) => Record<string, unknown>;
    }

    const macSign = requireFromTest(join(packageRoot, "scripts", "mac-sign.js")) as {
      default: (opts: MacSignOptions) => Promise<void>;
      sign: (opts: MacSignOptions) => Promise<void>;
      PLUGIN_HELPER_ENTITLEMENTS_PATH: string;
      createMacSigner: (deps?: {
        signAsync?: (opts: MacSignOptions) => Promise<void>;
        sleep?: (ms: number) => Promise<void>;
        maxAttempts?: number;
        baseDelayMs?: number;
      }) => (opts: MacSignOptions) => Promise<void>;
    };

    expect(macSign.default).toBe(macSign.sign);

    const appPath = "/tmp/release/mac-arm64/Neko Agent.app";
    const appPlist = join(packageRoot, "build", "entitlements.mac.plist");
    const inheritPlist = join(packageRoot, "build", "entitlements.mac.inherit.plist");
    const loginHelperPlist = join(packageRoot, "build", "entitlements.mac.login.plist");

    const received: MacSignOptions[] = [];
    const sleeps: number[] = [];
    const signMacApp = macSign.createMacSigner({
      signAsync: async (opts) => {
        received.push(opts);
        if (received.length < 3) {
          throw new Error("The timestamp service is not available.");
        }
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      maxAttempts: 4,
      baseDelayMs: 100,
    });

    await signMacApp({
      app: appPath,
      platform: "darwin",
      optionsForFile: (filePath) => {
        let entitlements = inheritPlist;
        if (filePath === appPath) {
          entitlements = appPlist;
        } else if (filePath.includes("Library/LoginItems")) {
          entitlements = loginHelperPlist;
        }
        return {
          entitlements,
          hardenedRuntime: true,
          timestamp: "http://timestamp.apple.com/ts01",
          additionalArguments: ["--strict"],
        };
      },
    });

    expect(received).toHaveLength(3);
    expect(sleeps).toEqual([100, 200]);

    const forwarded = received[0]!;
    const forFile = (relativePath: string) =>
      forwarded.optionsForFile!(relativePath ? posix.join(appPath, relativePath) : appPath);

    expect(forFile("")).toEqual({
      hardenedRuntime: true,
      timestamp: "http://timestamp.apple.com/ts01",
      additionalArguments: ["--strict"],
      entitlements: appPlist,
    });

    expect(forFile("Contents/Frameworks/Neko Agent Helper (Plugin).app")).toEqual({
      hardenedRuntime: true,
      timestamp: "http://timestamp.apple.com/ts01",
      additionalArguments: ["--strict"],
      entitlements: macSign.PLUGIN_HELPER_ENTITLEMENTS_PATH,
    });
    expect(
      forFile(
        "Contents/Frameworks/Neko Agent Helper (Plugin).app/Contents/MacOS/Neko Agent Helper (Plugin)",
      ).entitlements,
    ).toBe(macSign.PLUGIN_HELPER_ENTITLEMENTS_PATH);

    for (const libraryValidatedPath of [
      "Contents/Frameworks/Neko Agent Helper.app",
      "Contents/Frameworks/Neko Agent Helper.app/Contents/MacOS/Neko Agent Helper",
      "Contents/Frameworks/Neko Agent Helper (GPU).app",
      "Contents/Frameworks/Neko Agent Helper (GPU).app/Contents/MacOS/Neko Agent Helper (GPU)",
      "Contents/Frameworks/Neko Agent Helper (Renderer).app",
      "Contents/Frameworks/Neko Agent Helper (Renderer).app/Contents/MacOS/Neko Agent Helper (Renderer)",
      "Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt",
      "Contents/Resources/app.asar.unpacked/Neko Agent Helper (Plugin).app/Contents/MacOS/fake",
    ]) {
      expect(forFile(libraryValidatedPath).entitlements, libraryValidatedPath).toBe(inheritPlist);
    }

    expect(forFile("Contents/Library/LoginItems/Paseo Login Helper.app").entitlements).toBe(
      loginHelperPlist,
    );

    const masReceived: MacSignOptions[] = [];
    const masOpts: MacSignOptions = { app: appPath, platform: "mas" };
    await macSign.createMacSigner({
      signAsync: async (opts) => {
        masReceived.push(opts);
      },
    })(masOpts);
    expect(masReceived).toEqual([masOpts]);
  });

  it("verifies signed macOS entitlements and live ad-hoc addon dlopen behavior in packaged smoke", () => {
    const smoke = requireFromTest(join(packageRoot, "e2e", "packaged-app-smoke.js")) as {
      assertDarwinSigningAndLibraryValidation: (
        appPath: string,
        deps?: {
          platform?: NodeJS.Platform;
          arch?: string;
          log?: (message: string) => void;
          spawnSync?: (
            command: string,
            args: string[],
            options?: Record<string, unknown>,
          ) => { status: number | null; stdout: string; stderr: string };
        },
      ) => void;
    };

    const root = mkdtempSync(join(tmpdir(), "paseo-darwin-smoke-test-"));
    try {
      const appPath = join(root, "Neko Agent.app");
      const pluginHelperExe = join(
        appPath,
        "Contents",
        "Frameworks",
        "Neko Agent Helper (Plugin).app",
        "Contents",
        "MacOS",
        "Neko Agent Helper (Plugin)",
      );
      const genericHelperExe = join(
        appPath,
        "Contents",
        "Frameworks",
        "Neko Agent Helper.app",
        "Contents",
        "MacOS",
        "Neko Agent Helper",
      );
      const bundledAddon = join(
        appPath,
        "Contents",
        "Resources",
        "app.asar.unpacked",
        "node_modules",
        "@getpaseo",
        "server",
        "node_modules",
        "node-pty",
        "prebuilds",
        "darwin-arm64",
        "pty.node",
      );
      mkdirSync(dirname(pluginHelperExe), { recursive: true });
      mkdirSync(dirname(genericHelperExe), { recursive: true });
      mkdirSync(dirname(bundledAddon), { recursive: true });
      writeExecutable(pluginHelperExe, "#!/bin/sh\n");
      writeExecutable(genericHelperExe, "#!/bin/sh\n");
      writeFileSync(bundledAddon, "fake-mach-o");

      const entitlementsByPath = new Map<string, string>([
        [appPath, readFileSync(join(packageRoot, "build", "entitlements.mac.plist"), "utf8")],
        [
          join(appPath, "Contents", "Frameworks", "Neko Agent Helper.app"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.inherit.plist"), "utf8"),
        ],
        [
          join(appPath, "Contents", "Frameworks", "Neko Agent Helper (GPU).app"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.inherit.plist"), "utf8"),
        ],
        [
          join(appPath, "Contents", "Frameworks", "Neko Agent Helper (Renderer).app"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.inherit.plist"), "utf8"),
        ],
        [
          join(appPath, "Contents", "Frameworks", "Neko Agent Helper (Plugin).app"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.plugin.plist"), "utf8"),
        ],
      ]);

      const invocations: Array<{ command: string; args: string[] }> = [];
      const createFakeSpawn = (overrides?: {
        genericHelperResult?: {
          status: number;
          stdout: string;
          stderr: string;
        };
        sipEnabled?: boolean;
        missingRuntimeFlagFor?: string;
        entitlementsOverride?: Map<string, string>;
      }) => {
        const map = overrides?.entitlementsOverride ?? entitlementsByPath;
        const sipStatusLine = `System Integrity Protection status: ${overrides?.sipEnabled === false ? "disabled" : "enabled"}.\n`;
        const genericHelperResult = overrides?.genericHelperResult ?? {
          status: 1,
          stdout: "",
          stderr:
            "Error: dlopen(pty.node): code signature not valid for use in process: mapping process and mapped file (non-platform) have different Team IDs",
        };
        return (command: string, args: string[]) => {
          invocations.push({ command, args });
          if (command === "codesign") {
            if (args[0] === "-d" && args[1] === "-v") {
              const flags =
                overrides?.missingRuntimeFlagFor === args[2]
                  ? "flags=0x0(none)"
                  : "flags=0x10000(runtime)";
              return {
                status: 0,
                stdout: "",
                stderr: `CodeDirectory v=20500 size=100 ${flags}\n`,
              };
            }
            if (args[0] === "-d" && args[1] === "--entitlements") {
              return { status: 0, stdout: map.get(args[3]!) ?? "", stderr: "" };
            }
            if (args[0] === "--force") {
              return { status: 0, stdout: "", stderr: "" };
            }
          }
          if (command === "csrutil") {
            return { status: 0, stdout: sipStatusLine, stderr: "" };
          }
          if (command === pluginHelperExe) {
            return {
              status: 0,
              stdout: "fork,open,process,resize\n",
              stderr: "",
            };
          }
          if (command === genericHelperExe) {
            return genericHelperResult;
          }
          return {
            status: 1,
            stdout: "",
            stderr: `Unexpected command: ${command}`,
          };
        };
      };

      const addonLoadedResult = {
        status: 0,
        stdout: "fork,open,process,resize\n",
        stderr: "",
      };

      smoke.assertDarwinSigningAndLibraryValidation(appPath, {
        platform: "darwin",
        arch: "arm64",
        log: () => {},
        spawnSync: createFakeSpawn(),
      });

      expect(
        invocations.some((call) => call.command === "codesign" && call.args[0] === "--force"),
      ).toBe(true);
      expect(invocations.some((call) => call.command === pluginHelperExe)).toBe(true);
      expect(invocations.some((call) => call.command === genericHelperExe)).toBe(true);

      // When SIP is enabled, generic Helper must reject the ad-hoc-signed addon.
      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({
            genericHelperResult: addonLoadedResult,
            sipEnabled: true,
          }),
        }),
      ).toThrow(/Expected generic Helper to reject ad-hoc-signed addon/);

      // When host SIP is disabled (e.g. GitHub Actions macOS runners), the smoke still passes
      // after confirming Hardened Runtime flags, per-bundle entitlements, and Helper (Plugin) dlopen.
      const sipDisabledLogs: string[] = [];
      smoke.assertDarwinSigningAndLibraryValidation(appPath, {
        platform: "darwin",
        arch: "arm64",
        log: (message) => sipDisabledLogs.push(message),
        spawnSync: createFakeSpawn({
          genericHelperResult: addonLoadedResult,
          sipEnabled: false,
        }),
      });
      expect(sipDisabledLogs.some((line) => line.includes("host SIP is disabled"))).toBe(true);

      // Even when SIP is disabled, an unrelated non-zero generic Helper failure must still fail smoke.
      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({
            genericHelperResult: {
              status: 134,
              stdout: "",
              stderr: "Abort trap: 6",
            },
            sipEnabled: false,
          }),
        }),
      ).toThrow(/Expected generic Helper to reject ad-hoc-signed addon/);

      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({
            missingRuntimeFlagFor: join(appPath, "Contents", "Frameworks", "Neko Agent Helper.app"),
          }),
        }),
      ).toThrow(/Expected Hardened Runtime flag on Neko Agent Helper\.app/);

      const badEntitlements = new Map(entitlementsByPath);
      badEntitlements.set(
        appPath,
        readFileSync(join(packageRoot, "build", "entitlements.mac.plugin.plist"), "utf8"),
      );
      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({ entitlementsOverride: badEntitlements }),
        }),
      ).toThrow(/Unexpected macOS entitlements on Neko Agent\.app/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("installs the Linux helper as root-owned 4755 regardless of root's namespace access", () => {
  const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");
  expect(config).toContain("afterInstall: scripts/linux-sandbox/after-install.tpl");
  const installer = readFileSync(
    join(packageRoot, "scripts/linux-sandbox/after-install.tpl"),
    "utf8",
  );
  expect(installer).not.toContain("unshare");
  expect(installer).toContain("chown root:root '/opt/${sanitizedProductName}/chrome-sandbox'");
  expect(installer).toContain("chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox'");
  expect(installer).not.toContain("chmod 0755");
});

it("checks the Linux runtime icon against the builder's desktop icon", () => {
  const { assertLinuxDesktopIcon } = requireFromTest(
    join(packageRoot, "e2e/packaged-app-smoke.js"),
  );
  const { linux } = requireFromTest("js-yaml").load(
    readFileSync(join(packageRoot, "electron-builder.yml"), "utf8"),
  );
  const runtimeIcon = linux.extraResources.find((entry: { to: string }) => entry.to === "icon.png");
  expect(runtimeIcon.from).toBe(linux.icon);
  const root = mkdtempSync(join(tmpdir(), "neko-linux-icon-"));
  try {
    mkdirSync(join(root, "resources"));
    const icon = join(root, "resources/icon.png");
    copyFileSync(join(packageRoot, runtimeIcon.from), icon);
    assertLinuxDesktopIcon(root);
    writeFileSync(icon, "wrong icon");
    expect(() => assertLinuxDesktopIcon(root)).toThrow("resources/icon.png differs");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("prunes bundled Claude Agent SDK binaries whether hoisted or nested under @getpaseo/server", async () => {
  const { pruneNativeModules } = requireFromTest("../../scripts/after-pack.js");

  const root = mkdtempSync(join(tmpdir(), "paseo-after-pack-claude-sdk-"));
  try {
    const appOutDir = join(root, "dist");
    const unpackedNodeModules = join(
      appOutDir,
      "Neko Agent.app",
      "Contents",
      "Resources",
      "app.asar.unpacked",
      "node_modules",
    );
    const roots = [
      unpackedNodeModules,
      join(unpackedNodeModules, "@getpaseo", "server", "node_modules"),
    ];

    const fixtures = roots.map((moduleRoot) => {
      const bundledDir = join(moduleRoot, "@anthropic-ai", "claude-agent-sdk-darwin-arm64");
      const bundledBinary = join(bundledDir, "claude");
      const foreignRipgrepDir = join(
        moduleRoot,
        "@anthropic-ai",
        "claude-agent-sdk",
        "vendor",
        "ripgrep",
        "x64-linux",
      );
      const foreignRipgrep = join(foreignRipgrepDir, "rg");
      const keptRipgrep = join(
        moduleRoot,
        "@anthropic-ai",
        "claude-agent-sdk",
        "vendor",
        "ripgrep",
        "arm64-darwin",
        "rg",
      );
      mkdirSync(dirname(bundledBinary), { recursive: true });
      mkdirSync(dirname(foreignRipgrep), { recursive: true });
      mkdirSync(dirname(keptRipgrep), { recursive: true });
      writeFileSync(bundledBinary, "fake-claude-binary");
      writeFileSync(foreignRipgrep, "foreign-rg");
      writeFileSync(keptRipgrep, "kept-rg");
      return { bundledDir, foreignRipgrepDir, keptRipgrep };
    });

    pruneNativeModules(appOutDir, "darwin", "arm64", "Neko Agent");

    for (const { bundledDir, foreignRipgrepDir, keptRipgrep } of fixtures) {
      expect(existsSync(bundledDir)).toBe(false);
      expect(existsSync(foreignRipgrepDir)).toBe(false);
      expect(existsSync(keptRipgrep)).toBe(true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("rejects missing or stale packaged Chrome bridge components", () => {
  const { verifyChromeBridge } = requireFromTest("../../scripts/after-pack.js");
  const root = mkdtempSync(join(tmpdir(), "neko-extension-"));
  try {
    const dest = join(root, "chrome-bridge");
    mkdirSync(dest);
    for (const file of ["manifest.json", "worker.js"]) {
      expect(() => verifyChromeBridge(root)).toThrow(file);
      writeFileSync(join(dest, file), "old");
      expect(() => verifyChromeBridge(root)).toThrow("Stale Chrome bridge: " + file);
      copyFileSync(join(packageRoot, "chrome-bridge", file), join(dest, file));
    }
    verifyChromeBridge(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
