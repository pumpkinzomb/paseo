const fs = require("node:fs");
const path = require("node:path");

/** Bundle only Google Desktop's public-client metadata, never user tokens or arbitrary endpoints. */
function writePackagedGoogleOAuth(appOutDir, input, bundleName = "Paseo") {
  if (!input) return;
  let installed;
  try {
    const info = fs.lstatSync(input);
    if (!path.isAbsolute(input) || !info.isFile() || info.isSymbolicLink() || info.size > 4096)
      throw Error();
    const json = JSON.parse(fs.readFileSync(input, "utf8"));
    if (!json || Object.keys(json).length !== 1) throw Error();
    installed = json.installed;
    if (
      !installed ||
      typeof installed.client_id !== "string" ||
      !/^[A-Za-z0-9_-]{1,200}\.apps\.googleusercontent\.com$/.test(installed.client_id) ||
      (installed.client_secret !== undefined &&
        (typeof installed.client_secret !== "string" ||
          !/^[A-Za-z0-9_-]{1,500}$/.test(installed.client_secret))) ||
      installed.auth_uri !== "https://accounts.google.com/o/oauth2/auth" ||
      installed.token_uri !== "https://oauth2.googleapis.com/token"
    )
      throw Error();
  } catch {
    throw new Error("Invalid Paseo Google Desktop OAuth packaging configuration");
  }
  const dir = path.join(
    appOutDir,
    `${bundleName}.app`,
    "Contents",
    "Resources",
    "builtin-plugins",
    "external-connections",
    "google",
  );
  if (!fs.statSync(dir).isDirectory()) throw new Error("Packaged Google connector is missing");
  fs.writeFileSync(
    path.join(dir, "distribution-oauth.json"),
    JSON.stringify({
      clientId: installed.client_id,
      clientSecret: null,
    }),
    { flag: "wx", mode: 0o644 },
  );
}

module.exports = { writePackagedGoogleOAuth };
