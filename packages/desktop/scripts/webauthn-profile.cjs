const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function authorize(auth, team, appId, expiration) {
  const identifier = team + "." + appId;
  const group = identifier + ".webauthn";
  const groups = auth["keychain-access-groups"];
  if (
    !/^[A-Z0-9]{10}$/.test(team) ||
    appId !== "sh.paseo.local" ||
    !(Date.parse(expiration) > Date.now()) ||
    auth["com.apple.application-identifier"] !== identifier ||
    auth["com.apple.developer.team-identifier"] !== team ||
    auth["com.apple.security.get-task-allow"] ||
    auth["get-task-allow"] ||
    !Array.isArray(groups) ||
    !groups.some((v) => v === group || v === team + ".*")
  ) {
    throw Error("Expected a valid Neko Developer ID profile authorizing the app WebAuthn group");
  }
  return group;
}
function prepare(team, appId, profile) {
  if (!profile) return null;
  if (!path.isAbsolute(profile)) throw Error("An absolute provisioning profile path is required");
  const input = execFileSync("/usr/bin/security", ["cms", "-D", "-i", profile]);
  const field = (key, format) =>
    execFileSync("/usr/bin/plutil", ["-extract", key, format, "-o", "-", "-"], {
      input,
      encoding: "utf8",
    }).trim();
  const group = authorize(
    JSON.parse(field("Entitlements", "json")),
    team,
    appId,
    field("ExpirationDate", "raw"),
  );
  if (field("ProvisionsAllDevices", "raw") !== "true")
    throw Error("Expected Developer ID distribution profile");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "neko-webauthn-"));
  process.once("exit", () => fs.rmSync(temp, { force: true, recursive: true }));
  const entitlements = path.join(temp, "app.plist");
  const base = fs.readFileSync(path.join(__dirname, "../build/entitlements.mac.plist"), "utf8");
  fs.writeFileSync(
    entitlements,
    base.replace(
      "</dict>",
      [
        "<key>com.apple.application-identifier</key><string>" + team + "." + appId + "</string>",
        "<key>com.apple.developer.team-identifier</key><string>" + team + "</string>",
        "<key>keychain-access-groups</key><array><string>" + group + "</string></array>",
        "</dict>",
      ].join("\n"),
    ),
  );
  return {
    group,
    mac: { entitlements, provisioningProfile: profile, preAutoEntitlements: false },
    verify(bundle) {
      if (
        !fs
          .readFileSync(path.join(bundle, "Contents/embedded.provisionprofile"))
          .equals(fs.readFileSync(profile))
      )
        throw Error("Unexpected embedded profile");
      const signed = execFileSync("/usr/bin/codesign", ["-d", "--entitlements", "-", bundle], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const groups = JSON.parse(
        execFileSync(
          "/usr/bin/plutil",
          ["-extract", "keychain-access-groups", "json", "-o", "-", "-"],
          { input: signed, encoding: "utf8" },
        ),
      );
      if (groups.length !== 1 || groups[0] !== group) throw Error("Missing signed WebAuthn group");
    },
  };
}
module.exports = { prepare, authorize };
