import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

if (process.platform !== "darwin") process.exit(0);

const electron = createRequire(import.meta.url)("electron");
const root = await mkdtemp(join(tmpdir(), "neko-cross-host-browser-"));
const main = join(root, "main.cjs");
const hostPage = join(root, "index.html");
const registration = fileURLToPath(
  new URL("../dist/features/browser-webviews/index.js", import.meta.url),
);
const partitions = fileURLToPath(new URL("../dist/features/browser-partition.js", import.meta.url));
const marker = "Registered-preview-from-fixture";
const server = createServer((_, response) => {
  response.setHeader("Content-Type", "text/html");
  response.end(`<h1>${marker}</h1>`);
});
try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}/`;
  await writeFile(hostPage, "<!doctype html><title>Isolated Neko Electron host</title>");
  await writeFile(
    main,
    `
const assert = require("node:assert/strict");
const { app, BrowserWindow, session, webContents } = require("electron");
const { join } = require("node:path");
const { getBrowserPartition } = require(${JSON.stringify(partitions)});
const { registerAttachedPaseoBrowser, getPaseoBrowserScope } = require(${JSON.stringify(registration)});
app.setPath("userData", join(__dirname, "profile"));
app.setPath("sessionData", join(__dirname, "profile"));
app.setActivationPolicy("accessory");
async function main() {
  const partition = getBrowserPartition({ kind: "host", serverId: "mini-fixture" }, "default");
  const preparedSession = session.fromPartition(partition);
  await preparedSession.setProxy({ mode: "direct" });
  const window = new BrowserWindow({ show: false, webPreferences: { webviewTag: true } });
  const observed = new Promise((resolve, reject) => {
    window.webContents.once("did-attach-webview", (_, guest) => {
      const input = {
        browserId: "fixture-route",
        serverId: "book-fixture",
        workspaceId: "book-workspace",
        sender: window.webContents,
        partition,
        webContentsId: guest.id,
        findWebContents: (id) => webContents.fromId(id) ?? null,
        sessionFromPartition: (key) => session.fromPartition(key),
        isAllowedHostSession: (actual) => actual === preparedSession,
      };
      try {
        assert.equal(registerAttachedPaseoBrowser(input), false);
        assert.equal(registerAttachedPaseoBrowser({ ...input, routingServerId: "mini-fixture" }), true);
        assert.deepEqual(getPaseoBrowserScope(input.browserId), {
          serverId: "book-fixture", workspaceId: "book-workspace",
        });
        guest.once("did-finish-load", async () => {
          try {
            const title = await guest.executeJavaScript("document.querySelector('h1')?.textContent");
            assert.equal(title, ${JSON.stringify(marker)});
            resolve();
          } catch (error) { reject(error); }
        });
      } catch (error) { reject(error); }
    });
  });
  await window.loadFile(${JSON.stringify(hostPage)});
  await window.webContents.executeJavaScript(
    "const guest = document.createElement('webview');" +
    "guest.partition = " + JSON.stringify(partition) + ";" +
    "guest.src = " + ${JSON.stringify(JSON.stringify(origin))} + ";" +
    "document.body.appendChild(guest); void 0;"
  );
  await observed;
  console.log("PASS: native guest registered under the book workspace on the prepared fixture route");
}
app.whenReady().then(main).then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
`,
  );
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = await promisify(execFile)(electron, [main], { env, timeout: 10000 });
  assert.match(result.stdout, /PASS: native guest registered/);
  console.log(result.stdout.trim());
} finally {
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
