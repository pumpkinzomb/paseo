// Full Chrome for Testing only. Headless shell cannot exercise MV3.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const path = require("node:path");
const { startChromeShare, chromeShare } = require("../dist/features/chrome-share.js");

async function run() {
  const extension = path.resolve(__dirname, "../chrome-bridge");
  assert(process.env.NEKO_TEST_CHROME, "Set NEKO_TEST_CHROME to the Chrome for Testing executable");
  const context = await chromium.launchPersistentContext("", {
    executablePath: process.env.NEKO_TEST_CHROME,
    headless: true,
    channel: "chromium",
    args: [
      "--disable-extensions-except=" + extension,
      "--load-extension=" + extension,
      "--disable-background-networking",
    ],
  });
  const guests = [{}, {}];
  try {
    console.log("Chrome for Testing", context.browser()?.version());
    await context.route("**/*", (route) =>
      new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort(),
    );
    async function connect(guest) {
      const page = await context.newPage();
      page.on("pageerror", (e) => console.error(e.message));
      page.setDefaultTimeout(8000);
      await startChromeShare(guest, "https://accounts.google.com/", false, async (url) => {
        await page.goto(url);
      });
      assert.equal(new URL(page.url()).hash, "");
      await page.locator("#control").click();
      return page;
    }
    const first = await connect(guests[0]);
    const waiting = "After sign-in, click";
    await first.locator("#status").filter({ hasText: waiting }).waitFor();
    const next = await connect(guests[1]);
    await next.locator("#status").filter({ hasText: "Another connection" }).waitFor();
    assert(!chromeShare(guests[0]).control);
    chromeShare(guests[0]).stop();
    await first.locator("#status").filter({ hasText: "Sharing ended" }).waitFor();
    await next.locator("#control").click();
    await next.locator("#status").filter({ hasText: waiting }).waitFor();
    console.log("Extension handshake, contention, stop before sharing and reconnect passed");
  } finally {
    for (const guest of guests) chromeShare(guest)?.stop();
    await context.close();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
