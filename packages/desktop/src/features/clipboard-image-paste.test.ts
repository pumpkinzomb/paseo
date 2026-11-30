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
