import { describe, expect, it, vi } from "vitest";
import { readScreenshotForPaste } from "./clipboard-image-paste.js";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("readScreenshotForPaste", () => {
  it("reads only the PNG from mixed macOS clipboard data", async () => {
    const getType = vi.fn(async () => new Blob([new Uint8Array(Buffer.from(png, "base64"))]));
    await expect(
      readScreenshotForPaste({
        canRead: () => true,
        readClipboard: async () => [{ types: ["text/html", "image/png"], getType }],
      }),
    ).resolves.toBe(png);
    expect(getType).toHaveBeenCalledExactlyOnceWith("image/png");
  });

  it("reads a fresh native PNG after an earlier canonical PNG without caching the pasteboard", async () => {
    const rawPng = 'electron application/osclipboard;format="public.png"';
    const canonical = vi.fn(async () => new Blob([new Uint8Array(Buffer.from(png, "base64"))]));
    const native = vi.fn(async () => new Blob([new Uint8Array(Buffer.from(png, "base64"))]));
    const readClipboard = vi
      .fn()
      .mockResolvedValueOnce([{ types: ["image/png"], getType: canonical }])
      .mockResolvedValueOnce([
        { types: ["image/png"], getType: async () => new Blob([]) },
        {
          types: [rawPng, 'electron application/osclipboard;format="public.tiff"'],
          getType: native,
        },
      ]);
    const source = { canRead: () => true, readClipboard };
    await expect(readScreenshotForPaste(source)).resolves.toBe(png);
    await expect(readScreenshotForPaste(source)).resolves.toBe(png);
    expect(readClipboard).toHaveBeenCalledTimes(2);
    expect(native).toHaveBeenCalledExactlyOnceWith(rawPng);
  });

  it("does not read the clipboard when not authorized", async () => {
    const readClipboard = vi.fn(async () => []);
    await expect(
      readScreenshotForPaste({ canRead: () => false, readClipboard }),
    ).resolves.toBeNull();
    expect(readClipboard).not.toHaveBeenCalled();
  });

  it("ignores text-only data and aborts when focus changes during the read", async () => {
    const getType = vi.fn(async () => new Blob(["secret"]));
    await expect(
      readScreenshotForPaste({
        canRead: () => true,
        readClipboard: async () => [{ types: ["text/plain"], getType }],
      }),
    ).resolves.toBeNull();
    let focused = true;
    await expect(
      readScreenshotForPaste({
        canRead: () => focused,
        readClipboard: async () => {
          focused = false;
          return [{ types: ["image/png"], getType }];
        },
      }),
    ).resolves.toBeNull();
    expect(getType).not.toHaveBeenCalled();
  });
});
