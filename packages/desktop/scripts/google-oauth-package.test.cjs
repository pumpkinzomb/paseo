const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { writePackagedGoogleOAuth } = require("./google-oauth-package");

test("bundle only Google Desktop public client metadata", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-oauth-package-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const google = path.join(
    dir,
    "Paseo.app",
    "Contents",
    "Resources",
    "builtin-plugins",
    "external-connections",
    "google",
  );
  fs.mkdirSync(google, { recursive: true });
  const source = path.join(dir, "fixture.json");
  const installed = {
    client_id: "paseo-test.apps.googleusercontent.com",
    auth_uri: "https://accounts.google.com/o/oauth2/auth",
    token_uri: "https://oauth2.googleapis.com/token",
    client_secret: "test-secret",
    redirect_uris: ["http://localhost"],
    project_id: "do-not-ship",
  };
  fs.writeFileSync(source, JSON.stringify({ web: installed }));
  assert.throws(() => writePackagedGoogleOAuth(dir, source), /Invalid Paseo/);
  fs.writeFileSync(source, JSON.stringify({ installed, refresh_token: "do-not-ship" }));
  assert.throws(() => writePackagedGoogleOAuth(dir, source), /Invalid Paseo/);
  fs.writeFileSync(source, JSON.stringify({ installed }));
  writePackagedGoogleOAuth(dir, source);
  const output = path.join(google, "distribution-oauth.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(output, "utf8")), {
    clientId: installed.client_id,
    clientSecret: installed.client_secret,
  });
  assert.throws(() => writePackagedGoogleOAuth(dir, source), { code: "EEXIST" });
});
