const identity = require("./src/product-identity.json");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const root = path.resolve(__dirname, "../..");
const sourceRevision = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
}).trim();
if (!/^[a-f0-9]{40}$/.test(sourceRevision)) throw new Error("Invalid local source revision");
// Optional producer declaration. It becomes provenance only after the bundle is
// signed and independently verified; it is never publication or apply consent.
const predecessorRevision = process.env.PASEO_LOCAL_UPDATE_PREDECESSOR_REVISION;
if (
  predecessorRevision !== undefined &&
  (!/^[a-f0-9]{40}$/.test(predecessorRevision) || predecessorRevision === sourceRevision)
)
  throw new Error("Invalid local update predecessor revision");

module.exports = {
  extends: path.join(__dirname, "electron-builder.yml"),
  appId: identity.managedBundleId,
  // The bundle, main executable and Electron helpers must share one name.
  productName: identity.displayName,
  executableName: identity.displayName,
  electronDist: path.join(path.dirname(require.resolve("electron/package.json")), "dist"),
  directories: { output: path.join(root, ".lab", "packaged") },
  publish: null,
  extraMetadata: {
    paseoDistribution: {
      schemaVersion: 1,
      channel: "local",
      updatePolicy: "local-only",
      sourceRevision,
      versionArchiveReader: { schemaVersion: 1, protocol: "installed-version-reference-v1" },
      ...(predecessorRevision === undefined
        ? {}
        : { preparation: { schemaVersion: 1, predecessorRevision } }),
    },
  },
  mac: {
    // On macOS the unlocalized name must match the on-disk bundle before
    // Finder and Spotlight use the localized display name installed by afterPack.
    extendInfo: {
      CFBundleDisplayName: identity.displayName,
      // Electron resolves its Helper.app from the unlocalized bundle name.
      CFBundleName: identity.displayName,
      NekoProductName: identity.displayName,
      CFBundleDevelopmentRegion: "en",
      NSAppleEventsUsageDescription:
        "Neko Agent asks to control other apps on this Mac to perform tasks you request.",
      NSCalendarsFullAccessUsageDescription:
        "Neko Agent reads selected calendars for briefings and reminders. You can also create, edit, and delete events in these calendars.",
      NSCalendarsUsageDescription:
        "Neko Agent reads selected calendars for briefings and reminders. You can also create, edit, and delete events in these calendars.",
    },
    identity: "-",
    notarize: false,
    hardenedRuntime: true,
    target: [{ target: "dir", arch: [process.arch] }],
  },
};
