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
  const desktop = load(
    readFileSync(path.join(root, "packages/desktop/electron-builder.yml"), "utf8"),
  );
  const local = require("../packages/desktop/electron-builder.local.cjs");
  assert.equal(desktop.productName, "Neko Agent");
  assert.equal(desktop.appId, "sh.paseo.desktop");
  assert.equal(desktop.executableName, "Paseo");
  assert.deepEqual(desktop.protocols[0].schemes, ["paseo"]);
  assert.equal(local.appId, "sh.paseo.local");
  const identity = require("../packages/desktop/src/product-identity.json");
  assert.equal(local.mac.extendInfo.CFBundleName, local.productName);
  assert.equal(local.mac.extendInfo.CFBundleName, local.executableName);
  assert.equal(local.mac.extendInfo.NekoProductName, identity.displayName);
  assert.equal(identity.profileDirectory, "Paseo");
  assert.equal(local.productName, identity.displayName);
  assert.equal(local.executableName, identity.displayName);
  assert.equal(local.mac.extendInfo.CFBundleDisplayName, identity.displayName);
  assert.equal(local.mac.extendInfo.CFBundleDevelopmentRegion, "en");
  assert.match(local.mac.extendInfo.NSAppleEventsUsageDescription, /^Neko Agent /);
  assert.equal(
    desktop.mac.extendInfo.NSAppleEventsUsageDescription,
    local.mac.extendInfo.NSAppleEventsUsageDescription,
  );
  for (const key of ["NSCalendarsUsageDescription", "NSCalendarsFullAccessUsageDescription"]) {
    assert.match(local.mac.extendInfo[key], /^Neko Agent /);
    assert.equal(desktop.mac.extendInfo[key], local.mac.extendInfo[key]);
    assert.match(desktop.mac.extendInfo[key], /create, edit, and delete events/);
  }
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
  const expected = await sharp(master)
    .resize(512, 512, { fit: "contain" })
    .ensureAlpha()
    .raw()
    .toBuffer();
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

test("the automatic project icon and installable web icons come from the Neko master", async () => {
  const master = path.join(root, "packages/desktop/assets/neko-agent/master.png");
  const web = path.join(root, "packages/app/public");
  const manifest = JSON.parse(readFileSync(path.join(web, "manifest.json"), "utf8"));
  const touch = readFileSync(path.join(web, "apple-touch-icon.png"));
  assert.ok(touch.length <= 32 * 1024);
  assert.deepEqual(
    touch,
    await sharp(master)
      .resize(180, 180, { fit: "contain" })
      .flatten({ background: "#151820" })
      .png({ palette: true, colours: 256 })
      .toBuffer(),
  );
  for (const icon of manifest.icons) {
    const info = await sharp(path.join(web, icon.src)).metadata();
    assert.equal(icon.sizes, `${info.width}x${info.height}`);
  }
});

test("translated product names do not regress after an upstream merge", () => {
  for (const locale of ["ar", "en", "es", "fr", "ja", "ko", "pt-BR", "ru", "zh-CN", "mcp-server"]) {
    const messages = readFileSync(
      path.join(root, "packages/app/src/i18n/resources", locale + ".ts"),
      "utf8",
    );
    assert.doesNotMatch(messages.replaceAll("\\n", " "), /\bPaseo\b/, locale);
  }
});

test("Mac updates recognize both daemon names across the product rename", () => {
  const worker = readFileSync(
    path.join(root, "packages/server/src/server/daemon-worker.ts"),
    "utf8",
  );
  const installer = readFileSync(path.join(root, "scripts/signing/apply-mini.sh"), "utf8");
  assert.match(worker, /process[.]title = "Neko Agent Daemon"/);
  const names = installer.match(/pgrep -x '([^']+)'/)?.[1];
  assert.ok(names);
  const exact = new RegExp("^(?:" + names + ")$");
  for (const name of ["Paseo Daemon", "Neko Agent Daemon", "Neko Agent Daem"])
    assert.ok(exact.test(name));
  assert.ok(!exact.test("Neko Agent"));
});
