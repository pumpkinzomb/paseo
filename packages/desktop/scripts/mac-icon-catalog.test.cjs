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
} = require("./mac-icon-catalog");

const master = path.resolve(__dirname, "../assets/neko-agent/master.png");
test("uses opaque full-bleed desktop renditions without changing the master", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "neko-mac-icon-test-"));
  try {
    const source = path.join(dir, "Assets.xcassets");
    await prepareMacIconCatalog(master, source);
    const set = path.join(source, `${ICON_NAME}.appiconset`);
    const { images } = JSON.parse(
      await fs.readFile(path.join(set, "Contents.json"), "utf8")
    );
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
  "compiles an Apple asset catalog and preserves the legacy ICNS fallback",
  { skip: process.platform !== "darwin" },
  async () => {
    const dir = await fs.mkdtemp(
      path.join(os.tmpdir(), "neko-mac-icon-bundle-test-")
    );
    try {
      const contents = path.join(dir, "Paseo.app", "Contents");
      await fs.mkdir(path.join(contents, "Resources"), { recursive: true });
      const plist = path.join(contents, "Info.plist");
      await fs.writeFile(
        plist,
        '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIconFile</key><string>icon.icns</string></dict></plist>'
      );
      await buildMacIconCatalog({
        appOutDir: dir,
        bundleName: "Paseo",
        master,
      });
      assert.ok(
        (await fs.stat(path.join(contents, "Resources", "Assets.car"))).size > 0
      );
      const read = (key) =>
        execFileSync(
          "/usr/libexec/PlistBuddy",
          ["-c", "Print :" + key, plist],
          { encoding: "utf8" }
        ).trim();
      assert.equal(read("CFBundleIconName"), ICON_NAME);
      assert.equal(read("CFBundleIconFile"), "icon.icns");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
);
