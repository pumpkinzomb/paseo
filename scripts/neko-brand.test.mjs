import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const { load } = require("js-yaml");
const sharp = require("sharp");

test("Neko Agent is the visible product without changing the managed update identity", () => {
  const desktop = load(readFileSync(path.join(root, "packages/desktop/electron-builder.yml"), "utf8"));
  const local = require("../packages/desktop/electron-builder.local.cjs");
  assert.equal(desktop.productName, "Neko Agent");
  assert.equal(desktop.appId, "sh.paseo.desktop");
  assert.equal(desktop.executableName, "Paseo");
  assert.deepEqual(desktop.protocols[0].schemes, ["paseo"]);
  assert.equal(local.appId, "sh.paseo.local");
  assert.equal(local.productName, "Paseo");
  assert.equal(local.executableName, "Paseo");
  assert.deepEqual(local.mac.extendInfo, { CFBundleDisplayName: "Paseo", CFBundleDevelopmentRegion: "en" });
  assert.equal(desktop.mac.icon, "assets/neko-agent/icon.icns");
  assert.equal(desktop.win.icon, "assets/neko-agent/icon.ico");
  assert.equal(desktop.linux.icon, "assets/neko-agent/icon.png");
  assert.equal(desktop.nsis.shortcutName, "Neko Agent");
  const mobileConfig = readFileSync(path.join(root, "packages/app/app.config.js"), "utf8");
  assert.match(mobileConfig, /name: "Neko Agent"/);
  assert.match(mobileConfig, /packageId: "sh\.paseo"/);
  assert.match(mobileConfig, /scheme: "paseo"/);
});

test("the web, mobile and startup marks use the approved artwork", async () => {
  const asset = (name) => path.join(root, "packages/app/assets/images", name);
  const master = path.join(root, "packages/desktop/assets/neko-agent/master.png");
  const expected = await sharp(master).resize(512, 512, { fit: "contain" }).ensureAlpha().raw().toBuffer();
  const actual = await sharp(asset("splash-icon.png")).ensureAlpha().raw().toBuffer();
  assert.deepEqual(actual, expected);
  const appIcon = await sharp(asset("icon.png")).metadata();
  assert.equal(appIcon.width, 1024);
  assert.equal(appIcon.height, 1024);
  assert.equal(appIcon.hasAlpha, false);
  const base = readFileSync(asset("favicon.png"));
  for (const scheme of ["light", "dark"]) {
    assert.deepEqual(readFileSync(asset(`favicon-${scheme}.png`)), base);
    assert.notDeepEqual(readFileSync(asset(`favicon-${scheme}-running.png`)), base);
    assert.notDeepEqual(readFileSync(asset(`favicon-${scheme}-attention.png`)), base);
  }
});

