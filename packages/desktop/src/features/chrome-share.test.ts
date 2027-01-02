import { expect, it, vi } from "vitest";
import { Script } from "node:vm";
import { automationChromeShare, chromeShare, startChromeShare } from "./chrome-share.js";

it("uses the requesting palette without exposing CSS, navigation data or the pairing key", async () => {
  const guest = {};
  let address = "";
  await startChromeShare(
    guest,
    "https://example.org/private?secret=token",
    false,
    async (url) => {
      address = url;
    },
    false,
    {
      scheme: "dark",
      surface0: "#161820",
      surface1: "#1c1e27",
      accent: "#3b6fcf",
      accentBright: "#7eaaeb",
      accentForeground: "#3b6fcf",
      border: "#fff;</style><script>injected()</script>",
    },
  );
  try {
    const url = new URL(address);
    expect(url.search).toBe("");
    expect(url.pathname).toBe("/");
    const response = await fetch(url.origin);
    expect(response.headers.get("content-security-policy")).toContain("style-src 'nonce-");
    const html = await response.text();
    expect(html).toContain("color-scheme:dark;--bg:#161820;--surface:#1c1e27");
    expect(html).toContain("--accent:#3b6fcf;--ink:#ffffff");
    expect(html).toContain("--focus:#7eaaeb");
    expect(html).not.toMatch(/prefers-color-scheme|injected|secret|#20744a/i);
    expect(html).not.toContain(url.hash.slice(1));
  } finally {
    chromeShare(guest)?.stop();
  }
});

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
    expect(html).toContain('<html lang="ko">');
    expect(html).toContain("<details><summary>Chrome 확장 프로그램 설치 안내");
    expect(html).toContain('id="view" aria-describedby="viewInfo status" disabled');
    expect(html).toContain('id="control" aria-describedby="controlInfo status" hidden');
    expect(html).toContain("chromeMediaSourceId:data.stream,maxFrameRate:5");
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
    expect((await send("/same")).status).toBe(403);
    expect((await send("/frame", undefined, undefined, Buffer.alloc(35))).status).toBe(403);
    expect((await send("/frame", undefined, undefined, frame)).status).toBe(200);
    expect(chromeShare(guest)?.frame()).toEqual({ width: 1, height: 1, dataBase64 });
    expect((await send("/pause")).ok).toBe(true);
    expect(chromeShare(guest)?.paused).toBe(true);
    expect(chromeShare(guest)?.frame()).toBeUndefined();
    expect((await send("/same")).ok).toBe(false);
    expect((await send("/frame", undefined, undefined, frame)).ok).toBe(true);
    expect(chromeShare(guest)?.paused).toBe(false);
    const revision = chromeShare(guest)?.revision;
    expect(revision).toBeTruthy();
    expect((await send("/same")).ok).toBe(true);
    expect(chromeShare(guest)?.revision).toBe(revision);
    expect((await send("/frame", undefined, undefined, frame)).ok).toBe(true);
    expect(chromeShare(guest)?.revision).not.toBe(revision);
    const lifetime = await send("/lifetime");
    expect(lifetime.ok).toBe(true);
    await lifetime.body?.cancel();
    await vi.waitFor(async () => expect((await send("/lifetime")).ok).toBe(true));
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
    expect((await send("/same")).status).toBe(403);
    expect(await control.panel("test", 1.1, 0)).toBe(false);
    const click = control.panel("test", 0.3, 0.7);
    expect(await control.panel("test", 0.3, 0.7)).toBe(false);
    const queued = (await (await send("/frame", frame)).json()) as { id: string };
    expect(queued).toMatchObject({ task: { command: "panel", frameId: "test", x: 0.3, y: 0.7 } });
    await send("/result", JSON.stringify({ id: queued.id, result: { ok: true } }));
    expect(await click).toBe(true);
    const editor = "12345678-1234-4678-9234-123456789012";
    expect(await control.panelKey({ frameId: editor, key: "quit" })).toBe(false);
    const jump = control.panelKey({
      frameId: editor,
      key: "nextField",
      ref: editor,
      value: "수정",
    });
    const jumpRequest = await (await send("/frame", frame)).json();
    expect(jumpRequest.task).toMatchObject({
      command: "panelKey",
      key: "nextField",
      value: "수정",
    });
    await send(
      "/result",
      JSON.stringify({
        id: jumpRequest.id,
        result: { ok: true, editor, text: "기존 내용", multiline: true },
      }),
    );
    expect(await jump).toMatchObject({ id: editor, text: "기존 내용", multiline: true });
    const edit = control.panelText(editor, "한글");
    const sent = await (await send("/frame", frame)).json();
    expect(sent).toMatchObject({ task: { command: "panelText", ref: editor, value: "한글" } });
    expect(await (await send("/frame", frame)).json()).toBeNull();
    expect((await send("/result", JSON.stringify({ id: sent.id, result: { ok: true } }))).ok).toBe(
      true,
    );
    expect(await edit).toBe(true);
    const queuedEdit = control.panelText(editor, "이전 문서");
    expect((await send("/pause")).ok).toBe(true);
    expect(await queuedEdit).toBe(false);
    expect(await (await send("/frame", frame)).json()).toBeNull();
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
  runInNewContext(readFileSync("chrome-bridge/worker.js", "utf8"), {
    chrome,
    URL,
    setTimeout,
    clearTimeout,
  });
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
  const other = {
    ...port,
    sender: { ...port.sender, tab: { id: 2 } },
    postMessage: vi.fn(),
    disconnect: vi.fn(),
    onMessage: event(),
    onDisconnect: event(),
  };
  onConnectExternal.emit(other);
  const reconnect = "0c5634b0-2142-40d4-9144-f147ebe32dac";
  await other.onMessage.emit({ site, code: "d4a123", reconnect });
  await onClicked.emit({ id: 8, url });
  expect(other.postMessage).toHaveBeenLastCalledWith({ retry: true });
  await onClicked.emit({ id: 10, url });
  expect(getMediaStreamId).toHaveBeenLastCalledWith({ targetTabId: 10, consumerTabId: 2 });
  executeScript.mockResolvedValueOnce([{ result: { ok: true }, documentId: "second" }]);
  await port.onMessage.emit({ seq: 7, epoch: 1, task: { command: "snapshot" } });
  expect(executeScript).toHaveBeenLastCalledWith(
    expect.objectContaining({ target: { tabId: 8, documentIds: ["second"] } }),
  );
  await other.onMessage.emit({ seq: 8, epoch: 0, task: { command: "snapshot" } });
  expect(executeScript).toHaveBeenLastCalledWith(
    expect.objectContaining({ target: { tabId: 10, documentIds: ["only"] } }),
  );
  onUpdated.emit(8, { url: "https://accounts.google.com/signin" });
  expect(port.disconnect).toHaveBeenCalledTimes(2);
  expect(other.disconnect).not.toHaveBeenCalled();
  await other.onMessage.emit({ seq: 9, epoch: 0, task: { command: "snapshot" } });
  expect(other.postMessage).toHaveBeenLastCalledWith({ seq: 9, result: { ok: true } });
  other.onDisconnect.emit();
  const resumed = {
    ...other,
    name: "neko-resume:" + reconnect,
    onMessage: event(),
    onDisconnect: event(),
    postMessage: vi.fn(),
    disconnect: vi.fn(),
  };
  const wrong = { ...resumed, name: resumed.name + "x", disconnect: vi.fn() };
  onConnectExternal.emit(wrong);
  expect(wrong.disconnect).toHaveBeenCalledOnce();
  onConnectExternal.emit(resumed);
  expect(resumed.postMessage).toHaveBeenCalledWith({ resumed: true });
  await resumed.onMessage.emit({ seq: 10, epoch: 0, task: { command: "click" } });
  expect(resumed.postMessage).toHaveBeenLastCalledWith({ seq: 10, result: { error: true } });
  await resumed.onMessage.emit({ seq: 11, task: null });
  expect(resumed.postMessage).toHaveBeenLastCalledWith({ seq: 11, result: { ok: true, epoch: 1 } });
  expect(getMediaStreamId).toHaveBeenCalledTimes(2);
  onRemoved.emit(10);
  expect(resumed.disconnect).toHaveBeenCalledOnce();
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

it("limits mirrored clicks to the original visible control in the same document", async () => {
  const { readFileSync } = await import("node:fs");
  const worker = readFileSync("chrome-bridge/worker.js", "utf8");
  const click = vi.fn(),
    scrollBy = vi.fn();
  const button = {
    click,
    textContent: "Next",
    getAttribute: () => null,
    getBoundingClientRect: () => ({ top: 0, bottom: 20, left: 0, right: 20 }),
  };
  const location = { origin: "https://example.org", href: "https://example.org/a", pathname: "/a" };
  const scope = {
    location,
    innerWidth: 100,
    innerHeight: 100,
    scrollX: 0,
    scrollY: 0,
    crypto,
    window: { scrollBy },
    document: {
      querySelectorAll: (selector: string) => (selector.startsWith("a[") ? [button] : []),
      elementFromPoint: () => ({ closest: () => button, scrollHeight: 0, clientHeight: 0 }),
    },
  };
  const inspect = new Script(
    worker.slice(worker.indexOf("function inspect(")) + "\ninspect",
  ).runInNewContext(scope);
  const probe = () => inspect(location.origin, null, null).frameId;
  const act = (frameId: string, deltaY?: number) =>
    inspect(
      location.origin,
      { command: "panel", frameId, x: 0.1, y: 0.1, deadline: Date.now() + 2000, deltaY },
      null,
    );
  const id = probe();
  expect(act(id)).toEqual({ ok: true });
  expect(act(id)).toEqual({ error: true });
  const changed = probe();
  button.textContent = "Delete";
  expect(act(changed)).toEqual({ error: true });
  const before = probe();
  location.href = "https://example.org/b";
  expect(act(before)).toEqual({ error: true });
  expect(act(probe(), 250)).toEqual({ ok: true });
  expect(scrollBy).toHaveBeenCalledWith(0, 250);
  expect(click).toHaveBeenCalledOnce();
  location.pathname = "/login";
  expect(inspect(location.origin, null, null)).toBeNull();
});

it("sends only changed pixels and recovers a dropped transfer with a fresh frame", async () => {
  const guest = {};
  let address = "";
  await startChromeShare(guest, "https://example.org/", false, async (value) => {
    address = value;
  });
  try {
    const html = await (await fetch(new URL(address).origin)).text();
    const display = html.slice(
      html.indexOf("async function display("),
      html.indexOf("</script>", html.indexOf("async function display(")),
    );
    const paths: string[] = [];
    const track = {
      muted: true,
      readyState: "live",
      getSettings: () => ({ displaySurface: "browser" }),
    };
    const frames = ["A", "A", "B", "B", "B"];
    const canvas = {
      getContext: () => ({ drawImage: () => {} }),
      toBlob: (done: (blob: Blob) => void) => done(new Blob([frames.shift() ?? ""])),
    };
    const script = new Script(display + ";display(stream,false)");
    await script.runInNewContext({
      document: {
        createElement: (name: string) =>
          name === "canvas" ? canvas : { videoWidth: 30, videoHeight: 30, play: async () => {} },
      },
      stream: { getVideoTracks: () => [track] },
      crypto,
      btn: {},
      control: {},
      msg: {},
      stop: vi.fn(),
      copy: { stop: "Stop sharing" },
      showSession: vi.fn(),
      recordingReady: vi.fn(),
      restoring: false,
      canRecord: false,
      recordRow: null,
      status: vi.fn(),
      ended: false,
      setTimeout: (cb: () => void) => {
        track.muted = false;
        if (!frames.length) track.readyState = "ended";
        cb();
      },
      post: async (path: string) => {
        paths.push(path);
        if (paths.length === 5) throw Error("connection dropped");
      },
    });
    expect(paths).toEqual(["/pause", "/frame", "/same", "/frame", "/same", "/frame"]);
  } finally {
    chromeShare(guest)?.stop();
  }
});

it("launches a separate site alongside pairing only for explicit launches", async () => {
  for (const launch of [true, false]) {
    const guest = { getURL: () => "about:blank" };
    const open = vi.fn(async (_url: string, _site?: string) => {});
    await startChromeShare(guest, "https://example.org/path?private=secret", false, open, launch);
    try {
      const [picker, site] = open.mock.calls[0]!;
      expect(site).toBe(launch ? "https://example.org/" : undefined);
      const page = await (await fetch(picker)).text();
      expect(page).toContain("if(root && " + launch + ") control.click()");
      expect(page).not.toContain("secret");
      expect(chromeShare(guest)?.control).toBeUndefined();
    } finally {
      chromeShare(guest)?.stop();
      if (launch) expect(automationChromeShare(guest)).toMatchObject({ disconnected: true });
      else expect(automationChromeShare(guest)).toBeUndefined();
      guest.getURL = () => "https://example.org/";
      expect(automationChromeShare(guest)).toBeUndefined();
    }
  }
  const open = vi.fn();
  await expect(
    startChromeShare({}, "https://accounts.google.com/", false, open, true),
  ).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();
});

it("matches a single background window control and consumes its reference once", async () => {
  const { readFileSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const { chromeControl } = await import("./chrome-control.js");
  const worker = readFileSync("chrome-bridge/worker.js", "utf8");
  const location = { origin: "https://example.org", pathname: "/a", href: "https://example.org/a" };
  const click = vi.fn();
  const button = {
    tagName: "BUTTON",
    click,
    innerText: "Social channels",
    getAttribute: () => null,
    getClientRects: () => [1],
    isConnected: true,
    closest: () => null,
    contains: (e: unknown) => e === button,
    getBoundingClientRect: () => ({ left: 5, top: 10, width: 120, height: 30 }),
  };
  const elements = [button];
  const scope = {
    crypto,
    TextEncoder,
    location,
    screenX: 50,
    screenY: 60,
    outerWidth: 1400,
    outerHeight: 795,
    getComputedStyle: () => ({ visibility: "visible" }),
    document: {
      visibilityState: "visible",
      querySelectorAll: (s: string) => (s.startsWith("a[") ? elements : []),
      elementFromPoint: () => button,
    },
  };
  const inspect = new Script(
    worker.slice(worker.indexOf("function inspect(")) + "\ninspect",
  ).runInNewContext(scope);
  const control = chromeControl(location.origin + "/");
  const browserId = crypto.randomUUID();
  const windowPress = {
    role: "button" as const,
    name: button.innerText,
    x: 50,
    y: 60,
    width: 1400,
    height: 795,
    digest: createHash("sha256").update(location.href).digest("hex"),
  };
  async function execute(action: Parameters<typeof control.execute>[0]) {
    const response = control.execute(action);
    const job = control.take()!;
    control.reply(job.id, await inspect(location.origin, job.task, null));
    return response;
  }
  async function probe() {
    const result = await execute({ command: "snapshot", args: { browserId, windowPress } });
    return result?.command === "snapshot" ? result.windowPressRef : undefined;
  }
  const press = (ref: string) =>
    execute({
      command: "click",
      args: { browserId, ref, button: "left", doubleClick: false, modifiers: [] },
    });
  scope.screenX += 50;
  expect(await probe()).toBeUndefined();
  scope.screenX -= 50;
  elements.push({ ...button });
  expect(await probe()).toBeUndefined();
  elements.pop();
  const stale = (await probe())!;
  location.href += "#changed";
  expect(await press(stale)).toBeNull();
  expect(await probe()).toBeUndefined();
  location.href = "https://example.org/a";
  const ref = (await probe())!;
  expect(await press(ref)).toMatchObject({ command: "click", ref });
  expect(await press(ref)).toBeNull();
  expect(click).toHaveBeenCalledOnce();
});
