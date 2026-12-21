import { test, expect, vi } from "vitest";
import { streamDownload } from "./download-stream";
import { useDownloadStore, MAX_SESSION_DOWNLOAD_BYTES } from "./download-store";

test("large socket downloads wait for disk before reading again", async () => {
  const size = MAX_SESSION_DOWNLOAD_BYTES + 17;
  let written = 0;
  const close = vi.fn(async () => {});
  const readFile = vi.fn(async () => {
    throw Error("Unexpected whole read");
  });
  const store = useDownloadStore.getState;
  await store().startDownload({
    serverId: "srv",
    scopeId: "ws",
    fileName: "video.mp4",
    path: "video.mp4",
    daemonProfile: undefined,
    activeConnectionId: null,
    requestFileDownloadToken: async () => ({
      token: "tok",
      supportsRanges: true,
      size,
      fileName: null,
      mimeType: null,
      error: null,
    }),
    readFile,
    openSink: async () => ({
      write: async (offset, bytes) => {
        expect(offset).toBe(written);
        await Promise.resolve();
        written += bytes.length;
      },
      close,
    }),
    readRange: async (_, range) => {
      expect(range.offset).toBe(written);
      expect(range.length).toBeLessThanOrEqual(4 * 1024 * 1024);
      expect(range.revision).toBe(written ? "rev" : undefined);
      return { bytes: new Uint8Array(range.length), size: range.length, revision: "rev" };
    },
  });
  expect(store().downloads.get(store().activeDownloadId ?? "")).toMatchObject({
    status: "complete",
    progress: { percent: 1 },
  });
  expect(written).toBe(size);
  expect(close).toHaveBeenCalledWith(true);
  expect(readFile).not.toHaveBeenCalled();
});
test.each(["changed", "short", "disconnect"])("aborts on %s", async (reason) => {
  const close = vi.fn(async () => {});
  await expect(
    streamDownload(
      { write: async () => {}, close },
      async (_, r) => {
        if (r.offset && reason === "disconnect") throw Error("offline");
        return {
          size: r.length,
          bytes: new Uint8Array(r.offset && reason === "short" ? 0 : r.length),
          revision: r.offset && reason === "changed" ? "new" : "rev",
        };
      },
      "file",
      4 * 1024 * 1024 + 1,
      () => {},
    ),
  ).rejects.toThrow();
  expect(close).toHaveBeenCalledExactlyOnceWith(false);
});
