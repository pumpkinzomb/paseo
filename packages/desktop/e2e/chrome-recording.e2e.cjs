// Isolated background DOM path. Native ScreenCaptureKit requires a signed host.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
async function run() {
  const source = fs.readFileSync(path.join(__dirname, "../chrome-bridge/worker.js"), "utf8");
  const inspect = source.slice(source.indexOf("function inspect("));
  const browser = await chromium.launch({ headless: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neko-background-"));
  try {
    const context = await browser.newContext({ recordVideo: { dir } });
    const page = await context.newPage();
    const video = page.video();
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<button onclick=\"document.title=String(++window.count);this.textContent='Opened'\">Social channels</button><script>window.count=0</script>",
      }),
    );
    await page.goto("https://fixture.invalid/");
    await page.addScriptTag({ content: inspect });
    const other = await context.newPage();
    await other.setContent("<input autofocus>");
    await other.bringToFront();
    const task = (args) =>
      page.evaluate(
        (input) => window.inspect(location.origin, { ...input, deadline: Date.now() + 5000 }),
        args,
      );
    const before = await task({ command: "snapshot" });
    assert.match(before.snapshot, /Social channels/);
    const ref = before.snapshot.match(/@e\d+/)[0];
    const result = await task({ command: "click", ref });
    assert.equal(result.ok, true);
    const after = await task({ command: "snapshot" });
    assert.match(after.snapshot, /Opened/);
    assert.equal(after.title, "1");
    assert.equal(await other.evaluate(() => document.activeElement.tagName), "INPUT");
    assert.equal((await task({ command: "click", ref })).error, true);
    assert.equal(await page.title(), "1");
    await context.close();
    assert.ok(fs.statSync(await video.path()).size > 0);
    console.log(
      "PASS background Chrome bridge click, changed page, stale ref rejected, video saved",
    );
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
