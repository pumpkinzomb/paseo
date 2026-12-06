import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertDesktopTestWindowPolicy } from "./support/window-policy.mjs";

assertDesktopTestWindowPolicy({ background: true });
const require = createRequire(import.meta.url);
const electron = require("electron");
const compiled = (file) => fileURLToPath(new URL(`../dist/${file}`, import.meta.url));
const root = await mkdtemp(join(tmpdir(), "paseo-attachment-ingress-"));
const main = join(root, "fixture.cjs");
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const source = join(root, "picked.png");

try {
  await writeFile(source, Buffer.from(png, "base64"));
  await writeFile(
    main,
    `
const assert = require("node:assert/strict");
const { app, BrowserWindow, ipcMain, protocol } = require("electron");
const { registerAttachmentIpc } = require(${JSON.stringify(compiled("features/attachment-ipc.js"))});
const { isTrustedLocalUpdateSender } = require(${JSON.stringify(compiled("local-update/trusted-sender.js"))});
const { join } = require("node:path");
app.setPath("userData", join(__dirname, "profile"));
if (process.platform === "darwin") app.setActivationPolicy("accessory");
protocol.registerSchemesAsPrivileged([{ scheme: "paseo", privileges: { standard: true, secure: true } }]);
app.whenReady().then(async () => {
  protocol.handle("paseo", () => new Response("<html><body><textarea id='draft'>Keep this draft</textarea></body></html>", {
    headers: { "content-type": "text/html" },
  }));
  const makeWindow = () => {
    const win = new BrowserWindow({ show: false, focusable: false, webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: ${JSON.stringify(compiled("preload.js"))},
    } });
    win.on("show", () => { console.error("Fixture window became visible"); app.exit(2); });
    return win;
  };
  const win = makeWindow();
  const guest = makeWindow();
  registerAttachmentIpc((event) => isTrustedLocalUpdateSender(event, win.webContents));
  let releaseLegacy;
  let confirmLegacyEntered;
  const legacyEntered = new Promise((resolve) => { confirmLegacyEntered = resolve; });
  ipcMain.handle("paseo:invoke", () => new Promise((resolve) => {
    releaseLegacy = resolve;
    confirmLegacyEntered();
  }));
  try {
    await Promise.all([win.loadURL("paseo://app/draft"), guest.loadURL("paseo://app/guest")]);
    assert.equal(win.isVisible(), false);
    const hang = win.webContents.executeJavaScript("window.paseoDesktop.invoke('write_attachment_bytes', {})");
    await legacyEntered;
    const result = await win.webContents.executeJavaScript(\`(async () => {
      const bridge = window.paseoDesktop.attachments;
      const draft = document.getElementById("draft");
      const bytes = Uint8Array.from(atob(${JSON.stringify(png)}), (x) => x.charCodeAt(0));
      const disk = ${JSON.stringify(source)};
      const picked = await bridge.invoke("copy_attachment_file", {
        attachmentId: "disk-picked", sourcePath: disk, extension: ".png",
      });
      draft.value += " after interaction";
      const paste1 = await bridge.invoke("write_attachment_bytes", {
        attachmentId: "paste-one", bytes, extension: ".png",
      });
      const paste2 = await bridge.invoke("write_attachment_base64", {
        attachmentId: "paste-two", base64: ${JSON.stringify(png)}, extension: ".png",
      });
      const decoded = [];
      for (const item of [picked, paste1, paste2]) {
        const data = await bridge.invoke("read_file_base64", { path: item.path });
        const image = new Image();
        image.src = "data:image/png;base64," + data;
        await image.decode();
        decoded.push({ same: data === ${JSON.stringify(png)}, width: image.naturalWidth });
      }
      return { draft: draft.value, decoded };
    })()\`);
    assert.deepEqual(result, {
      draft: "Keep this draft after interaction",
      decoded: [{ same: true, width: 1 }, { same: true, width: 1 }, { same: true, width: 1 }],
    });
    await assert.rejects(
      guest.webContents.executeJavaScript("window.paseoDesktop.attachments.invoke('read_file_base64', {})"),
      /require the Neko Agent application frame/,
    );
    await assert.rejects(
      win.webContents.executeJavaScript("window.paseoDesktop.attachments.invoke('constructor', {})"),
      /Unknown attachment command/,
    );
    releaseLegacy();
    await hang;
    console.log("Verified: real sandboxed IPC and disk copies, three decoded images, same draft, legacy IPC stalled, untrusted window denied.");
  } finally {
    win.destroy();
    guest.destroy();
  }
  app.exit(0);
}).catch((error) => { console.error(error); app.exit(1); });
`,
  );

  const env = { ...process.env, PASEO_HOME: join(root, "data") };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [main], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));
  const timeout = setTimeout(() => child.kill("SIGKILL"), 25_000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    assert.equal(code, 0, output);
    assert.match(output, /three decoded images/);
    console.log(output.trim());
  } finally {
    clearTimeout(timeout);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
