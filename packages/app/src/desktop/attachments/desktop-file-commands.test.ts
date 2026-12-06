import { afterEach, expect, it, vi } from "vitest";
import { getDesktopHost } from "@/desktop/host";
import { copyDesktopAttachmentFile, writeDesktopAttachmentBytes } from "./desktop-file-commands";
import { readDesktopFileBase64 } from "./desktop-preview-url";

vi.mock("@/desktop/host", () => ({ getDesktopHost: vi.fn() }));
afterEach(() => vi.resetAllMocks());

it("uses the dedicated route for repeated image writes, picked files, and previews", async () => {
  const desktop = vi.fn(async () => new Promise(() => {}));
  const attach = vi.fn().mockResolvedValue({ path: "/managed/x.png", byteSize: 3 });
  vi.mocked(getDesktopHost).mockReturnValue({ invoke: desktop, attachments: { invoke: attach } });
  const bytes = new Uint8Array([1, 2, 3]);
  await writeDesktopAttachmentBytes({ attachmentId: "first", bytes, extension: ".png" });
  await writeDesktopAttachmentBytes({ attachmentId: "second", bytes, extension: ".png" });
  await copyDesktopAttachmentFile({ attachmentId: "picked", sourcePath: "/fixture/picked.png" });
  attach.mockResolvedValueOnce("AQID");
  await expect(readDesktopFileBase64("/managed/x.png")).resolves.toBe("AQID");
  expect(attach.mock.calls.map(([command]) => command)).toEqual([
    "write_attachment_bytes",
    "write_attachment_bytes",
    "copy_attachment_file",
    "read_file_base64",
  ]);
  expect(desktop).not.toHaveBeenCalled();
});

it("uses the legacy route only when an older preload has no attachment bridge", async () => {
  const invoke = vi.fn().mockResolvedValue({ path: "/managed/x", byteSize: 3 });
  vi.mocked(getDesktopHost).mockReturnValue({ invoke });
  await copyDesktopAttachmentFile({ attachmentId: "old", sourcePath: "/fixture/picked.png" });
  expect(invoke).toHaveBeenCalledExactlyOnceWith("copy_attachment_file", {
    attachmentId: "old",
    sourcePath: "/fixture/picked.png",
    extension: null,
  });
});

it("does not replay a failed write through the legacy route", async () => {
  const legacy = vi.fn();
  const native = vi.fn().mockRejectedValue(new Error("fixture"));
  vi.mocked(getDesktopHost).mockReturnValue({ invoke: legacy, attachments: { invoke: native } });
  await expect(
    writeDesktopAttachmentBytes({
      attachmentId: "single",
      bytes: new Uint8Array([1]),
    }),
  ).rejects.toThrow("fixture");
  expect(native).toHaveBeenCalledTimes(1);
  expect(legacy).not.toHaveBeenCalled();
});
