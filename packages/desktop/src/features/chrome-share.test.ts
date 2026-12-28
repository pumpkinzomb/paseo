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
    const cancelled = control.execute({ command: "snapshot", args: { browserId: "browser" } });
    chromeShare(guest)?.stop();
    expect(await cancelled).toBeNull();
  } finally {
    chromeShare(guest)?.stop();
  }
});

it("requires a local top-frame picker and a toolbar gesture, then pins to one document", async () => {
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
  onConnectExternal.emit(port);
  await port.onMessage.emit({ site: "https://example.org", code: "d4a123" });
  expect(executeScript).not.toHaveBeenCalled();
  await onClicked.emit({ id: 8, url: "https://example.org/home" });
  expect(getMediaStreamId).toHaveBeenCalledWith({ targetTabId: 8, consumerTabId: 1 });
  await port.onMessage.emit({ seq: 1, task: { command: "snapshot" } });
  expect(executeScript).toHaveBeenLastCalledWith(
    expect.objectContaining({ target: { tabId: 8, documentIds: ["only"] } }),
  );
  onUpdated.emit(8, { status: "loading" });
  await port.onMessage.emit({ seq: 2, task: { command: "click" } });
  expect(executeScript).toHaveBeenCalledTimes(2);
  expect(port.disconnect).toHaveBeenCalledTimes(2);
});
