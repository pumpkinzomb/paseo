const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const sharp = require("sharp");
const { execFileSync } = require("node:child_process");
const {
  prepareMacIconCatalog,
  buildMacIconCatalog,
  ICON_NAME,
  FALLBACK_ICON,
} = require("./mac-icon-catalog");

const master = path.resolve(__dirname, "../assets/neko-agent/master.png");
test("uses opaque full-bleed desktop renditions without changing the master", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "neko-mac-icon-test-"));
  try {
    const source = path.join(dir, "Assets.xcassets");
    await prepareMacIconCatalog(master, source);
    const set = path.join(source, `${ICON_NAME}.appiconset`);
    const { images } = JSON.parse(await fs.readFile(path.join(set, "Contents.json"), "utf8"));
    assert.equal(images.length, 10);
    for (const image of images) {
      const info = await sharp(path.join(set, image.filename)).metadata();
      const pixels = Number(image.size.split("x")[0]) * Number(image.scale[0]);
      assert.equal(info.width, pixels);
      assert.equal(info.height, pixels);
      assert.equal(info.hasAlpha, false);
    }
    assert.equal((await sharp(master).metadata()).hasAlpha, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test(
  "packages the cat icon and exposes Neko Agent to Spotlight without renaming the app",
  { skip: process.platform !== "darwin" },
  async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "neko-mac-icon-bundle-test-"));
    try {
      const contents = path.join(dir, "Neko Agent.app", "Contents");
      await fs.mkdir(path.join(contents, "Resources"), { recursive: true });
      const plist = path.join(contents, "Info.plist");
      const fallback = await fs.readFile(path.resolve(__dirname, "../assets/neko-agent/icon.icns"));
      await fs.writeFile(path.join(contents, "Resources", "icon.icns"), fallback);
      await fs.mkdir(path.join(contents, "MacOS"));
      await fs.writeFile(path.join(contents, "MacOS", "Neko Agent"), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      await fs.writeFile(
        plist,
        '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIconFile</key><string>icon.icns</string><key>CFBundleName</key><string>Neko Agent</string><key>CFBundleDisplayName</key><string>Neko Agent</string><key>CFBundleDevelopmentRegion</key><string>en</string><key>CFBundleIdentifier</key><string>invalid.local.neko-packaging-test</string><key>CFBundleExecutable</key><string>Neko Agent</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>',
      );
      const local = require("../electron-builder.local.cjs");
      for (const key of ["CFBundleName", "NekoProductName"]) {
        execFileSync("/usr/bin/plutil", [
          "-replace",
          key,
          "-string",
          local.mac.extendInfo[key],
          plist,
        ]);
      }
      await buildMacIconCatalog({
        appOutDir: dir,
        bundleName: "Neko Agent",
        master,
      });
      assert.ok((await fs.stat(path.join(contents, "Resources", "Assets.car"))).size > 0);
      const read = (key) =>
        execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :" + key, plist], {
          encoding: "utf8",
        }).trim();
      assert.equal(read("CFBundleIconName"), ICON_NAME);
      assert.equal(read("CFBundleIconFile"), FALLBACK_ICON);
      assert.deepEqual(
        await fs.readFile(path.join(contents, "Resources", FALLBACK_ICON)),
        fallback,
      );
      assert.equal(read("CFBundleName"), read("CFBundleExecutable"));
      assert.equal(read("NekoProductName"), "Neko Agent");
      assert.equal(read("CFBundleExecutable"), "Neko Agent");
      const spotlight = execFileSync(
        "/usr/bin/mdimport",
        ["-t", "-d2", path.join(dir, "Neko Agent.app")],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      for (const lang of ["en", "ko", "ja"]) {
        assert.ok(spotlight.includes(lang + ' = "Neko Agent";'));
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "window permission helper embeds the product name with its original signing ID",
  { skip: process.platform !== "darwin", timeout: 150000 },
  async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "neko permission helper-"));
    try {
      const { buildNativeHelper } = require("./maintenance-rename");
      const { displayName } = require("../src/product-identity.json");
      const file = await buildNativeHelper(dir, process.arch, displayName, "window-assist");
      const input = execFileSync("/usr/bin/otool", ["-X", "-P", file]);
      const plist = JSON.parse(
        execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
          input,
          encoding: "utf8",
        }),
      );
      assert.equal(plist.CFBundleName, displayName);
      assert.equal(plist.CFBundleDisplayName, displayName);
      assert.equal(plist.CFBundleIdentifier, "paseo-window-assist");
      assert.equal(plist.CFBundleExecutable, path.basename(file));
      assert.ok(!(await fs.readdir(dir)).some((name) => name.startsWith(".window-info-")));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
);
