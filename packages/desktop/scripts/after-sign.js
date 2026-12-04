const path = require("node:path");

const { smokePackagedDesktopApp } = require("../e2e/packaged-app-smoke.js");

const { verifyGoogleKeychainHelper } = require("./google-keychain");

exports.default = async function afterSign(context) {
  const bundleName = context.packager.appInfo.productFilename;
  if (context.electronPlatformName === "darwin") {
    verifyGoogleKeychainHelper(context.appOutDir, bundleName);
  }
  if (process.env.PASEO_DESKTOP_SMOKE !== "1") {
    return;
  }

  if (context.electronPlatformName !== "darwin") {
    return;
  }

  await smokePackagedDesktopApp({
    appPath: path.join(context.appOutDir, `${bundleName}.app`),
  });
};
