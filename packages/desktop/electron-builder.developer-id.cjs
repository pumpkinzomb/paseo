const path = require("node:path");
const base = require("./electron-builder.local.cjs");
const policy = require("../../scripts/signing/developer-id-policy.cjs");
const settings = policy.readSettings(process.env);
const passkeys = require("./scripts/webauthn-profile.cjs").prepare(
  settings.teamId,
  base.appId,
  process.env.NEKO_WEB_AUTHN_PROFILE,
);
module.exports = {
  ...base,
  extraMetadata: {
    ...base.extraMetadata,
    ...(passkeys ? { nekoWebAuthnGroup: passkeys.group } : {}),
  },
  directories: { output: path.resolve(__dirname, "../../.lab/developer-id") },
  forceCodeSigning: true,
  beforePack: (context) => {
    if (context.electronPlatformName !== "darwin")
      throw new Error("Developer ID configuration is macOS only");
    policy.preflight();
    // This override replaces the shared YAML hook, so run it explicitly.
    return require("./scripts/before-pack-memory.js").default(context);
  },
  afterSign: async (context) => {
    if (context.electronPlatformName !== "darwin")
      throw new Error("Developer ID configuration is macOS only");
    require("./scripts/installed-dependencies.cjs").checkBundle(
      path.join(context.appOutDir, "Neko Agent.app"),
    );
    passkeys?.verify(path.join(context.appOutDir, "Neko Agent.app"));
    policy.verifyBundle(path.join(context.appOutDir, "Neko Agent.app"), settings);
    await require("./scripts/after-sign.js").default(context);
  },
  // Submission is a separate owner-authorized action, never a build side effect.
  publish: null,
  mac: {
    ...base.mac, // electron-builder selects the certificate class itself and rejects the prefix.
    identity: settings.identity.slice("Developer ID Application: ".length),
    ...passkeys?.mac,
    hardenedRuntime: true,
    notarize: false,
  },
};
