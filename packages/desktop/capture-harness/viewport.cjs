// Isolated Electron guest. No existing profile, login, network or visible windows.
const { app, BrowserWindow, webContents, nativeImage } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
// Run with node so the temporary profile is removed after Chromium exits.
if (!process.versions.electron) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "neko-viewport-"));
  try {
    const result = require("node:child_process").spawnSync(
      require("electron"),
      [__filename, root],
      { stdio: "inherit", timeout: 30000 },
    );
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    if (!process.exitCode && process.argv.includes("--video")) {
      const { execFileSync } = require("node:child_process");
      const video = path.join(root, "capture.mp4");
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-framerate",
        "2",
        "-i",
        path.join(root, "%d.png"),
        "-vf",
        "scale=340:400",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        video,
      ]);
      const rgb = execFileSync("ffmpeg", [
        "-v",
        "error",
        "-i",
        video,
        "-vf",
        "scale=1:1",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-",
      ]);
      assert.equal(rgb.length, 18);
      for (let i = 0; i < 6; i++) assert(rgb[3 * i + (i % 2) * 2] > 200);
      console.log("MP4 decoded all 6 frames in order");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
  return;
}
const root = process.argv[2];
assert(root && path.basename(root).startsWith("neko-viewport-"));
app.setPath("userData", root);
app.dock?.hide();
const timeout = setTimeout(() => {
  console.error("capture stalled");
  app.exit(1);
}, 20000);
app
  .whenReady()
  .then(async () => {
    const { adaptWebContents } = require("../dist/features/browser-automation/ipc.js");
    const { executeAutomationCommand } = require("../dist/features/browser-automation/service.js");
    const win = new BrowserWindow({
      width: 1135,
      height: 1337,
      useContentSize: true,
      show: false,
      focusable: false,
      webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false },
    });
    try {
      await win.loadURL(
        "data:text/html," +
          encodeURIComponent(
            '<body style="margin:0"><webview style="width:100vw;height:100vh" src="about:blank"></webview>',
          ),
      );
      const id = await win.webContents.executeJavaScript(`new Promise(resolve=>{
 const guest=document.querySelector('webview');
 const ready=()=>resolve(guest.getWebContentsId());
 try{ready()}catch{guest.addEventListener('dom-ready',ready,{once:true})}
 })`);
      const guest = webContents.fromId(id);
      await guest.loadURL(
        "data:text/html," +
          encodeURIComponent(
            '<body style="background:red;height:3000px"><button onclick="document.body.style.background=\'blue\'">change</button>',
          ),
      );
      const worker = fs.readFileSync(path.join(__dirname, "../chrome-bridge/worker.js"), "utf8");
      const inspect = worker.slice(worker.indexOf("function inspect("));
      await guest.executeJavaScript("document.body.insertAdjacentHTML('beforeend','<input>')");
      const run = (task) =>
        guest.executeJavaScript(
          "(" +
            inspect +
            ")(location.origin," +
            JSON.stringify({ ...task, deadline: Date.now() + 4000 }) +
            ")",
        );
      const refs = (await run({ command: "snapshot" })).snapshot.match(/@e[0-9]+/g);
      assert.equal(refs.length, 2);
      assert((await run({ command: "click", ref: refs[0] })).ok);
      assert.equal(await guest.executeJavaScript("document.body.style.background"), "blue");
      assert((await run({ command: "fill", ref: refs[1], value: "hello" })).ok);
      assert.equal(await guest.executeJavaScript("document.querySelector('input').value"), "hello");
      await run({ command: "snapshot" });
      assert((await run({ command: "click", ref: refs[0] })).error);
      await guest.executeJavaScript("document.querySelector('input').type='password'");
      assert.equal(await run({ command: "snapshot" }), null);
      await guest.executeJavaScript("document.querySelector('input').remove()");
      console.log("Chrome DOM snapshot, fill, click, stale reference and password guard passed");
      let tab = adaptWebContents(guest);
      const normal = tab.executeJavaScript;
      const browserId = "shared";
      const scope = { serverId: "local", workspaceId: "fixture" };
      const registry = {
        listRegisteredBrowserIdsForWorkspace: () => [browserId],
        getTabContents: (targetId) => (targetId === browserId ? tab : null),
        getBrowserScope: () => scope,
        getWorkspaceActiveBrowserId: () => browserId,
      };
      const pixels = [];
      for (const mode of [
        "native",
        "subscription",
        "animation",
        "animation",
        "subscription",
        "native",
      ]) {
        const index = pixels.length;
        tab = adaptWebContents(guest);
        await normal("document.body.style.background='red'");
        if (index % 2) await normal("document.querySelector('button').click()");
        if (mode === "subscription") {
          tab.captureFrame = () => new Promise(() => {});
        } else if (mode === "animation") {
          tab.executeJavaScript = () => new Promise(() => {});
        }
        const payload = await executeAutomationCommand(
          {
            type: "browser.automation.execute.request",
            requestId: String(index),
            workspaceId: scope.workspaceId,
            command: { command: "screenshot", args: { browserId, fullPage: false } },
          },
          registry,
          { serverId: scope.serverId, uploadRoot: null },
        );
        assert(payload.ok, JSON.stringify(payload.error));
        assert.equal(payload.result.mimeType, "image/png");
        const png = Buffer.from(payload.result.dataBase64, "base64");
        fs.writeFileSync(path.join(root, index + ".png"), png);
        const image = nativeImage.createFromBuffer(png);
        assert(!win.isVisible() && !win.isFocusable());
        const { width, height } = image.getSize();
        assert(Math.abs(width / height - 1135 / 1337) < 0.01);
        const pixel = image.toBitmap().subarray(0, 4);
        assert(pixel[3] > 0);
        pixels.push([...pixel]);
        console.log(mode, width, height, pixels.at(-1));
      }
      assert.notDeepEqual(pixels[0], pixels[1]);
      return true;
    } finally {
      win.destroy();
    }
  })
  .then(
    () => {
      clearTimeout(timeout);
      return app.exit(0);
    },
    (err) => {
      console.error(err);
      app.exit(1);
    },
  );
