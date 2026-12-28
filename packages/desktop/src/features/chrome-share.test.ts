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
