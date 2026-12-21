const path = require("node:path");
const base = require("./electron-builder.local.cjs");
const policy = require("../../scripts/signing/developer-id-policy.cjs");
const settings = policy.readSettings(process.env);
module.exports = {
  ...base,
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
    const resources = path.join(context.appOutDir, "Paseo.app/Contents/Resources/local-memory");
    for (const name of [
      "worker.mjs",
      "model_quantized.onnx",
      "tokenizer.json",
      "tokenizer_config.json",
      "cross/model_qint8_arm64.onnx",
      "ort-wasm-simd-threaded.wasm",
      "ort-wasm-simd-threaded.mjs",
    ]) {
      const file = require("node:fs").lstatSync(path.join(resources, name));
      if (!file.isFile() || !file.size) throw Error("Missing signed memory resource: " + name);
    }
    policy.verifyBundle(path.join(context.appOutDir, "Paseo.app"), settings);
    await require("./scripts/after-sign.js").default(context);
  },
  // Submission is a separate owner-authorized action, never a build side effect.
  publish: null,
  mac: {
    ...base.mac, // electron-builder selects the certificate class itself and rejects the prefix.
    identity: settings.identity.slice("Developer ID Application: ".length),
    hardenedRuntime: true,
    notarize: false,
  },
};
