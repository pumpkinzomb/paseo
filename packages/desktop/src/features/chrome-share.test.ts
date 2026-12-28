import { expect, it, vi } from "vitest";
import { Script } from "node:vm";
import { chromeShare, startChromeShare } from "./chrome-share.js";

it("binds one Chrome picker to one guest, strips login parameters and forgets the frame on stop", async () => {
  const guest = {};
  let address = "";
  await startChromeShare(
    guest,
    "https://example.org/signin?private=secret",
    true,
    async (value) => {
      address = value;
    },
  );
  try {
    const { origin, hash } = new URL(address);
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const html = await (await fetch(origin)).text();
    expect(html).not.toContain(hash.slice(1));
    expect(html).not.toContain("secret");
    const script = new Script(
      html.split("<script nonce=")[1]!.split('">')[1]!.split("</script>")[0]!,
    );
    expect(script).toBeDefined();
    expect(html).toContain("chromeMediaSourceId:data.stream,maxFrameRate:2");
    expect(html).toContain("frameRate:{max:2}");
    expect(html).toContain("if(canvas.width!==width)");
    expect(html).toContain("if(canvas.height!==height)");
    const send = (path: string, key = hash.slice(1), source = origin, body?: Buffer) =>
      fetch(origin + path, {
        method: "POST",
        headers: { origin: source, "x-neko-share": key, "content-type": "image/png" },
        body: body ? new Uint8Array(body) : undefined,
      });
    expect((await send("/start", "wrong")).status).toBe(403);
    expect((await send("/start", undefined, "https://example.org")).status).toBe(403);
    expect(await (await send("/start")).text()).toBe("https://example.org/");
    expect((await send("/start")).status).toBe(403);
    const dataBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";
    const frame = Buffer.from(dataBase64, "base64");
    expect((await send("/frame", undefined, undefined, Buffer.alloc(35))).status).toBe(403);
    expect((await send("/frame", undefined, undefined, frame)).status).toBe(200);
    expect(chromeShare(guest)?.frame()).toEqual({ width: 1, height: 1, dataBase64 });
    expect(chromeShare({})).toBeUndefined();
    const other = vi.fn();
    await startChromeShare(guest, "", false, other);
    expect(other).not.toHaveBeenCalled();
    expect((await send("/stop")).ok).toBe(true);
    expect(chromeShare(guest)).toBeUndefined();
  } finally {
    chromeShare(guest)?.stop();
  }
});
it("releases the loopback listener if Chrome cannot start", async () => {
  const guest = {};
  await expect(
    startChromeShare(guest, "", false, async () => {
      throw Error("missing");
    }),
  ).rejects.toThrow("missing");
  expect(chromeShare(guest)).toBeUndefined();
});

it("ties the bundled extension to this picker and delivers each operation only once", async () => {
  const { readFileSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const manifest = JSON.parse(readFileSync("chrome-bridge/manifest.json", "utf8"));
  const id = createHash("sha256")
    .update(Buffer.from(manifest.key, "base64"))
    .digest("hex")
    .slice(0, 32)
    .split("")
    .map((n) => String.fromCharCode(97 + parseInt(n, 16)))
    .join("");
  expect(manifest.permissions.sort()).toEqual(["activeTab", "scripting", "tabCapture"]);
  expect(manifest.host_permissions).toBeUndefined();
  const guest = {};
  let address = "";
  await startChromeShare(guest, "https://example.org/login", false, async (value) => {
    address = value;
  });
  try {
    const { origin, hash } = new URL(address);
    const send = (endpoint: string, body?: Uint8Array<ArrayBuffer> | string) =>
      fetch(origin + endpoint, {
        method: "POST",
        headers: { origin, "X-Neko-Share": hash.slice(1), "Content-Type": "image/png" },
        body,
      });
    expect(await (await fetch(origin)).text()).toContain(id);
    expect((await send("/control")).status).toBe(403);
    await send("/start");
    expect((await send("/control")).ok).toBe(true);
    const control = chromeShare(guest)!.control!;
    const pending = control.execute({ command: "snapshot", args: { browserId: "browser" } });
    const frame = new Uint8Array(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const job = (await (await send("/frame", frame)).json()) as { id: string };
    expect(job).toMatchObject({ task: { command: "snapshot" } });
    expect(await (await send("/frame", frame)).json()).toBeNull();
    const reply = JSON.stringify({
      id: job.id,
      result: { snapshot: "Welcome", count: 0, title: "Page" },
    });
    expect((await send("/result", reply)).ok).toBe(true);
    expect(await pending).toMatchObject({ command: "snapshot", snapshot: "Welcome" });
    expect((await send("/result", reply)).status).toBe(403);
    expect(chromeShare(guest)?.frame()).toBeDefined();
    expect((await send("/pause")).ok).toBe(true);
    expect(chromeShare(guest)?.frame()).toBeUndefined();
    const cancelled = control.execute({ command: "snapshot", args: { browserId: "browser" } });
    chromeShare(guest)?.stop();
    expect(await cancelled).toBeNull();
  } finally {
    chromeShare(guest)?.stop();
  }
});

it.each([
  ["https://example.org", "https://example.org/home", true],
  [null, "https://example.org/home", true],
  [null, "https://accounts.google.com/", false],
  [null, "https://myaccount.google.com/", false],
  [null, "http://127.0.0.1/", false],
  ["https://example.org", "https://wrong.example/", false],
] as const)("pins the toolbar selection from %s to %s", async (site, url, allowed) => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const event = () => {
    let fire: (...args: unknown[]) => unknown = () => undefined;
    return {
      addListener(listener: typeof fire) {
        fire = listener;
      },
      emit: (...args: unknown[]) => fire(...args),
    };
  };
  const onConnectExternal = event(),
    onClicked = event(),
    onRemoved = event(),
    onUpdated = event();
  const executeScript = vi.fn(async () => [{ result: { ok: true }, documentId: "only" }]);
  const getMediaStreamId = vi.fn(async () => "stream");
  const chrome = {
    runtime: { onConnectExternal },
    action: { onClicked, setBadgeText: vi.fn() },
    tabs: { onRemoved, onUpdated },
    scripting: { executeScript },
    tabCapture: { getMediaStreamId },
  };
  runInNewContext(readFileSync("chrome-bridge/worker.js", "utf8"), { chrome, URL });
  const port = {
    name: "neko-tab-v1",
    sender: { frameId: 1, url: "http://127.0.0.1:65001/", tab: { id: 1 } },
    onDisconnect: event(),
    onMessage: event(),
    postMessage: vi.fn(),
    disconnect: vi.fn(),
  };
  onConnectExternal.emit(port);
  expect(port.disconnect).toHaveBeenCalledOnce();
  port.sender.frameId = 0;
  for (const suffix of ["#short", "?q=tab", "extra"]) {
    const invalid = {
      ...port,
      sender: { ...port.sender, url: port.sender.url + suffix },
      disconnect: vi.fn(),
    };
    onConnectExternal.emit(invalid);
    expect(invalid.disconnect).toHaveBeenCalledOnce();
  }
  if (site === null) port.sender.url += "#d4a123" + "b".repeat(58);
  onConnectExternal.emit(port);
  await port.onMessage.emit({ site, code: "d4a123" });
  expect(port.postMessage).toHaveBeenCalledWith({ ready: true, protocol: 2 });
  await port.onMessage.emit({ keepAlive: true });
  const second = { ...port, postMessage: vi.fn(), disconnect: vi.fn() };
  onConnectExternal.emit(second);
  expect(second.postMessage).toHaveBeenCalledWith({ busy: true });
  expect(second.disconnect).toHaveBeenCalledOnce();
  expect(executeScript).not.toHaveBeenCalled();
  await onClicked.emit({ id: 8, url });
  if (!allowed) {
    expect(executeScript).not.toHaveBeenCalled();
    expect(getMediaStreamId).not.toHaveBeenCalled();
    expect(port.postMessage).toHaveBeenLastCalledWith({ retry: true });
    await onClicked.emit({ id: 9, url: "https://example.org/home" });
    expect(getMediaStreamId).toHaveBeenCalledWith({ targetTabId: 9, consumerTabId: 1 });
    return;
  }
  expect(port.postMessage).toHaveBeenCalledWith({
    stream: "stream",
    origin: "https://example.org",
  });
  expect(getMediaStreamId).toHaveBeenCalledWith({ targetTabId: 8, consumerTabId: 1 });
  await port.onMessage.emit({ seq: 1, epoch: 0, task: { command: "snapshot" } });
  expect(executeScript).toHaveBeenLastCalledWith(
    expect.objectContaining({ target: { tabId: 8, documentIds: ["only"] } }),
  );
  onUpdated.emit(8, { status: "loading" });
  await port.onMessage.emit({ seq: 2, task: { command: "click" } });
  expect(executeScript).toHaveBeenCalledTimes(2);
  expect(port.disconnect).toHaveBeenCalledTimes(1);
  expect(port.postMessage).toHaveBeenLastCalledWith({ seq: 2, result: { error: true } });
  await port.onMessage.emit({ seq: 3, task: null });
  expect(port.postMessage).toHaveBeenLastCalledWith({ seq: 3, result: { paused: true } });
  onUpdated.emit(8, { status: "complete" });
  executeScript.mockResolvedValueOnce([{ result: { ok: true }, documentId: "second" }]);
  await port.onMessage.emit({ seq: 4, task: null });
  expect(port.postMessage).toHaveBeenLastCalledWith({ seq: 4, result: { ok: true, epoch: 1 } });
  await port.onMessage.emit({ seq: 5, epoch: 0, task: { command: "click" } });
  expect(executeScript).toHaveBeenCalledTimes(3);
  executeScript.mockResolvedValueOnce([{ result: { ok: true }, documentId: "second" }]);
  await port.onMessage.emit({ seq: 6, epoch: 1, task: { command: "snapshot" } });
  expect(executeScript).toHaveBeenLastCalledWith(
    expect.objectContaining({ target: { tabId: 8, documentIds: ["second"] } }),
  );
  expect(getMediaStreamId).toHaveBeenCalledOnce();
  onUpdated.emit(8, { url: "https://accounts.google.com/signin" });
  expect(port.disconnect).toHaveBeenCalledTimes(2);
});

it("offers a clean sign-in and only enables control once a valid site is selected", async () => {
  const guest = {};
  let address = "";
  await startChromeShare(guest, "https://accounts.google.com/", true, async (value) => {
    address = value;
  });
  try {
    const { origin, hash } = new URL(address);
    const html = await (await fetch(origin)).text();
    expect(html).toContain('site.href=root||"https://accounts.google.com/"');
    const post = (path: string, site?: string) =>
      fetch(origin + path, {
        method: "POST",
        headers: {
          origin,
          "X-Neko-Share": hash.slice(1),
          ...(site ? { "X-Neko-Site": site } : {}),
        },
      });
    expect(await (await post("/start")).text()).toBe("");
    for (const site of [
      undefined,
      "https://accounts.google.com",
      "https://myaccount.google.com",
      "http://localhost",
      "https://site.example/path?token=private",
    ]) {
      expect((await post("/control", site)).status).toBe(403);
    }
    expect(chromeShare(guest)?.connectedSite).toBeUndefined();
    expect((await post("/control", "https://site.example")).ok).toBe(true);
    expect(chromeShare(guest)?.connectedSite).toBe("https://site.example/");
    expect((await post("/control", "https://other.example")).status).toBe(403);
  } finally {
    chromeShare(guest)?.stop();
  }
});

it("offers installed Chromium browsers only and rejects arbitrary executables", async () => {
  const { installedTabBrowsers, browserBundle } = await import("./chrome-targets.js");
  const installed = new Set([
    "/Applications/Google Chrome.app",
    "/Users/test/Applications/Brave Browser.app",
  ]);
  expect(installedTabBrowsers("/Users/test", (file) => installed.has(file))).toEqual([
    "Chrome",
    "Brave",
  ]);
  expect(browserBundle("Edge")).toBe("com.microsoft.edgemac");
  expect(() => browserBundle("/usr/bin/env")).toThrow();
});
