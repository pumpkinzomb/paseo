// Exercise the extension's document-side function in a fresh Chromium fixture.
// No extension permissions, user profile, login or external network are used.
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const source = readFileSync(
  new URL("../packages/desktop/chrome-bridge/worker.js", import.meta.url),
  "utf8",
);
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<body style="height:2600px"><button style="position:absolute;left:10px;top:10px;width:160px;height:80px" onclick="window.count++">Next</button><input style="margin-left:300px" placeholder="Search"></body>',
    }),
  );
  await page.goto("https://panel.example/");
  await page.addScriptTag({
    content: source.slice(source.indexOf("function inspect(")) + "\nwindow.count=0;",
  });
  const result = await page.evaluate(() => {
    const run = (task) =>
      window.inspect(location.origin, task ? { ...task, deadline: Date.now() + 3000 } : null, null);
    const probe = () => run(null).frameId;
    const click = (frameId) => run({ command: "panel", x: 0.05, y: 0.05, frameId });
    const id = probe();
    const clicked = click(id);
    const duplicate = click(id);
    const moved = probe();
    document.querySelector("button").style.left = "20px";
    const stale = click(moved);
    const read = run({ command: "snapshot" });
    const ref = read.snapshot.match(/Search.*?ref=(@e[0-9]+)/)?.[1];
    const typed = run({ command: "fill", ref, value: "sample" });
    const rect = document.querySelector("input").getBoundingClientRect();
    const edit = () =>
      run({
        command: "panel",
        frameId: probe(),
        x: (rect.left + 5) / innerWidth,
        y: (rect.top + 5) / innerHeight,
      }).editor;
    const editor = edit();
    const commit = (idToEdit) => run({ command: "panelText", ref: idToEdit, value: "한글" });
    const korean = commit(editor);
    const duplicateText = commit(editor);
    const staleId = edit();
    document.querySelector("button").focus();
    const staleEdit = commit(staleId);
    const old = probe();
    run({ command: "panel", frameId: old, x: 0.5, y: 0.5, deltaY: 300 });
    const scrolled = click(old);
    const y = window.scrollY;
    history.replaceState(null, "", "/signin");
    return {
      count: window.count,
      clicked,
      duplicate,
      stale,
      typed,
      korean,
      duplicateText,
      staleEdit,
      text: document.querySelector("input").value,
      y,
      scrolled,
      login: run(null),
    };
  });
  assert.deepEqual(result, {
    count: 1,
    clicked: { ok: true },
    duplicate: { error: true },
    stale: { error: true },
    typed: { ok: true },
    korean: { ok: true },
    duplicateText: { error: true },
    staleEdit: { error: true },
    text: "한글",
    y: 300,
    scrolled: { error: true },
    login: null,
  });
  const keys = await page.evaluate(() => {
    history.replaceState(null, "", "/form");
    document.body.innerHTML =
      '<input value="기존 내용"><input disabled><textarea>둘째</textarea><button onclick="window.count++">Find me</button>';
    window.scrollTo(0, 0);
    const run = (task) =>
      window.inspect(location.origin, task ? { ...task, deadline: Date.now() + 3000 } : null, null);
    const key = (commandKey, ref, value) =>
      run({ command: "panelKey", frameId: run(null).frameId, key: commandKey, ref, value });
    const first = key("nextField");
    const second = key("nextField", first.editor, "수정");
    const back = key("previousField", second.editor, "두 줄\n테스트");
    const button = key("previousField", back.editor, "수정");
    const clicked = key("enter", button.editor);
    const stale = key("enter", button.editor);
    const found = key("find", undefined, "Find me");
    const cleared = key("escape");
    const old = run(null).frameId;
    history.replaceState(null, "", "/other");
    const staleReload = run({ command: "panelKey", key: "reload", frameId: old });
    return {
      first: first.text,
      second: second.text,
      multi: second.multiline,
      back: back.text,
      value: document.querySelector("textarea").value,
      clicked,
      stale,
      count: window.count,
      found,
      cleared,
      staleReload,
    };
  });
  assert.deepEqual(keys, {
    first: "기존 내용",
    second: "둘째",
    multi: true,
    back: "수정",
    value: "두 줄\n테스트",
    clicked: { ok: true },
    stale: { error: true },
    count: 2,
    found: { ok: true },
    cleared: { ok: true },
    staleReload: { error: true },
  });
  const reloaded = page.waitForEvent("load", { timeout: 5000 });
  await page.evaluate(() =>
    window.inspect(
      location.origin,
      {
        command: "panelKey",
        key: "reload",
        frameId: window.inspect(location.origin, null, null).frameId,
        deadline: Date.now() + 3000,
      },
      null,
    ),
  );
  await reloaded;
  assert.equal(await page.locator("input").getAttribute("placeholder"), "Search");
  console.log("Chromium panel fixture passed", browser.version());
} finally {
  await browser.close();
}
