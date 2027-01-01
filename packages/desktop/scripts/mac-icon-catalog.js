const identity = require("../src/product-identity.json");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const ICON_NAME = "NekoAgentIcon";
const FALLBACK_ICON = ICON_NAME + ".icns";
const ICON_SIZES = [16, 32, 128, 256, 512];
const SAVE = (file, content) => fs.writeFile(file, JSON.stringify(content));
const INFO = { author: "xcode", version: 1 };

async function prepareMacIconCatalog(master, catalog) {
  const sharp = require("sharp");
  const metadata = await sharp(master).metadata();
  if (!metadata.width || metadata.width !== metadata.height)
    throw new Error("Expected the square Neko icon master");
  const size = metadata.width;
  const offset = Math.round(size * 0.043);
  const crop = {
    left: offset,
    top: offset,
    width: size - offset * 2,
    height: size - offset * 2,
  };
  const iconset = path.join(catalog, ICON_NAME + ".appiconset");
  await fs.mkdir(iconset, { recursive: true });
  const images = [];
  for (const points of ICON_SIZES) {
    for (const scale of [1, 2]) {
      const filename = `icon-${points}@${scale}x.png`;
      images.push({
        filename,
        idiom: "mac",
        size: `${points}x${points}`,
        scale: `${scale}x`,
      });
      // A full-bleed opaque tile lets macOS apply the only outer mask. The
      // approved drawing remains unchanged; old systems still get the .icns.
      await sharp(master)
        .extract(crop)
        .resize(points * scale, points * scale)
        .flatten({ background: "#07070a" })
        .png()
        .toFile(path.join(iconset, filename));
    }
  }
  await SAVE(path.join(catalog, "Contents.json"), { info: INFO });
  await SAVE(path.join(iconset, "Contents.json"), { images, info: INFO });
}

async function buildMacIconCatalog({
  appOutDir,
  bundleName,
  master = path.join(__dirname, "../assets/neko-agent/master.png"),
  minimum = "13.0",
  usePrebuilt = false,
}) {
  if (usePrebuilt) {
    // Nix doesn't provide Xcode actool. Retain electron-builder's verified
    // fallback contract without changing the signed release's default path.
    const icon = path.join(appOutDir, bundleName + ".app", "Contents", "Resources", "icon.icns");
    const bytes = await fs.readFile(icon);
    if (
      bytes.length <= 8 ||
      bytes.toString("ascii", 0, 4) !== "icns" ||
      bytes.readUInt32BE(4) !== bytes.length
    ) {
      throw new Error("Expected a valid prebuilt macOS .icns icon");
    }
    return;
  }
  if (!/^[0-9]+(?:\.[0-9]+){1,2}$/.test(minimum))
    throw new Error("Invalid macOS icon deployment target");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "neko-mac-icon-catalog-"));
  try {
    const source = path.join(tmp, "Neko.xcassets");
    const output = path.join(tmp, "compiled");
    const partialPlist = path.join(tmp, "asset-info.plist");
    await fs.mkdir(output);
    await prepareMacIconCatalog(master, source);
    execFileSync(
      "/usr/bin/xcrun",
      [
        "actool",
        "--compile",
        output,
        "--platform",
        "macosx",
        "--minimum-deployment-target",
        minimum,
        "--app-icon",
        ICON_NAME,
        "--output-partial-info-plist",
        partialPlist,
        "--target-device",
        "mac",
        source,
      ],
      { timeout: 60000, stdio: ["ignore", "pipe", "pipe"] },
    );
    const assetName = execFileSync(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleIconName", partialPlist],
      { encoding: "utf8" },
    ).trim();
    if (assetName !== ICON_NAME) throw new Error("Unexpected compiled macOS icon");
    const contents = path.join(appOutDir, `${bundleName}.app`, "Contents");
    const resources = path.join(contents, "Resources");
    const plist = path.join(contents, "Info.plist");
    const dest = path.join(resources, "Assets.car");
    await fs.copyFile(path.join(output, "Assets.car"), dest, fs.constants.COPYFILE_EXCL);
    execFileSync("/usr/libexec/PlistBuddy", [
      "-c",
      `Add :CFBundleIconName string ${ICON_NAME}`,
      plist,
    ]);
    // Age out the old generic icon resource name without touching the bundle ID.
    // Spotlight and Finder may use the legacy fallback instead of Assets.car.
    await fs.copyFile(
      path.join(resources, "icon.icns"),
      path.join(resources, FALLBACK_ICON),
      fs.constants.COPYFILE_EXCL,
    );
    execFileSync("/usr/libexec/PlistBuddy", [
      "-c",
      `Set :CFBundleIconFile ${FALLBACK_ICON}`,
      plist,
    ]);
    await fs.unlink(path.join(resources, "icon.icns"));

    if (bundleName === identity.managedBundleName) {
      // Match the stable managed filename at the base level; the user-visible
      // name comes from the signed English/Korean localization resources.
      for (const locale of ["en", "ko", "ja", "zh_CN", "es", "fr", "pt_BR", "ru", "ar"]) {
        const folder = path.join(resources, `${locale}.lproj`);
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(
          path.join(folder, "InfoPlist.strings"),
          ["CFBundleDisplayName", "CFBundleName"]
            .map((key) => `"${key}" = ${JSON.stringify(identity.displayName)};\n`)
            .join(""),
          { flag: "wx" },
        );
      }
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

module.exports = { ICON_NAME, FALLBACK_ICON, prepareMacIconCatalog, buildMacIconCatalog };
