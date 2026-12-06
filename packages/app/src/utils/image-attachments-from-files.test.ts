import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  collectImageFilesFromClipboardData,
  collectTransferredFiles,
  filesToImageAttachments,
  readImagePasteWithDesktopFallback,
} from "./image-attachments-from-files";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AttachmentStore } from "@/attachments/types";

function createClipboardItem(params: { kind: string; type: string; file?: File | null }) {
  return {
    kind: params.kind,
    type: params.type,
    getAsFile: () => params.file ?? null,
  };
}

function createTestStore(): AttachmentStore {
  let sequence = 0;
  return {
    storageType: "web-indexeddb",
    async save(input) {
      sequence += 1;
      const id = input.id ?? `att-${sequence}`;
      const mimeType = input.mimeType ?? "image/jpeg";
      const fileName = input.fileName ?? null;
      let byteSize = 0;
      if (input.source.kind === "blob") {
        byteSize = input.source.blob.size;
      } else if (input.source.kind === "data_url") {
        byteSize = input.source.dataUrl.length;
      } else if (input.source.kind === "file_uri") {
        byteSize = input.source.uri.length;
      } else {
        byteSize = input.source.bytes.byteLength;
      }
      return {
        id,
        mimeType,
        storageType: "web-indexeddb",
        storageKey: id,
        fileName,
        byteSize,
        createdAt: 1700000000000 + sequence,
      };
    },
    async encodeBase64() {
      throw new Error("not used in this test");
    },
    async readBytes() {
      throw new Error("not used in this test");
    },
    async resolvePreviewUrl() {
      throw new Error("not used in this test");
    },
    async delete() {},
    async garbageCollect() {},
  };
}

beforeEach(() => {
  __setAttachmentStoreForTests(createTestStore());
});

afterEach(() => {
  __setAttachmentStoreForTests(null);
});

describe("collectImageFilesFromClipboardData", () => {
  it("returns only image files from clipboard items", () => {
    const imagePng = new File([new Uint8Array([0, 1, 2, 3])], "paste.png", {
      type: "image/png",
    });
    const textFile = new File(["not image"], "notes.txt", {
      type: "text/plain",
    });

    const files = collectImageFilesFromClipboardData({
      items: [
        createClipboardItem({ kind: "string", type: "text/plain" }),
        createClipboardItem({
          kind: "file",
          type: "text/plain",
          file: textFile,
        }),
        createClipboardItem({
          kind: "file",
          type: "image/png",
          file: imagePng,
        }),
        createClipboardItem({
          kind: "file",
          type: "image/jpeg",
          file: null,
        }),
      ],
    });

    expect(files).toEqual([{ file: imagePng, mimeType: "image/png" }]);
  });

  it("allows the desktop fallback for empty Chromium image placeholders", async () => {
    const empty = new File([], "screenshot.png", { type: "image/png" });
    const files = collectImageFilesFromClipboardData({
      files: [empty],
      items: [createClipboardItem({ kind: "file", type: "image/png", file: empty })],
    });
    expect(files).toEqual([]);
    const result = await readImagePasteWithDesktopFallback(files, async () => "iVBORw==");
    expect(result[0]?.file.size).toBe(4);
  });

  it("recovers clipboard images exposed only through the file list", () => {
    const file = new File(["image"], "Screenshot.PNG", { type: "" });
    const files = collectImageFilesFromClipboardData({ files: [file], items: [] });
    expect(files).toEqual([{ file, mimeType: "image/png" }]);
  });

  it("uses the file MIME when an item does not report a MIME", () => {
    const file = new File(["image"], "paste.png", { type: "image/png" });
    const files = collectImageFilesFromClipboardData({
      items: [createClipboardItem({ kind: "file", type: "", file })],
    });
    expect(files).toEqual([{ file, mimeType: "image/png" }]);
  });

  it("does not attach the same file from both transfer representations", () => {
    const file = new File(["image"], "paste.png", { type: "image/png" });
    expect(
      collectImageFilesFromClipboardData({
        files: [file],
        items: [createClipboardItem({ kind: "file", type: "image/png", file })],
      }),
    ).toEqual([{ file, mimeType: "image/png" }]);
  });

  it("ignores SVG clipboard files", () => {
    const svgFile = new File(["<svg />"], "logo.svg", {
      type: "image/svg+xml",
    });

    const files = collectImageFilesFromClipboardData({
      items: [
        createClipboardItem({
          kind: "file",
          type: "image/svg+xml",
          file: svgFile,
        }),
      ],
    });

    expect(files).toEqual([]);
  });

  it("returns an empty array when clipboard data is missing", () => {
    expect(collectImageFilesFromClipboardData(undefined)).toEqual([]);
  });
});

describe("collectTransferredFiles", () => {
  it("recovers a dropped file from the items list without treating the URL as a file", () => {
    const file = new File(["image"], "drop.png", { type: "image/png" });
    expect(
      collectTransferredFiles({
        files: [],
        items: [
          createClipboardItem({ kind: "string", type: "text/uri-list" }),
          createClipboardItem({ kind: "file", type: file.type, file }),
        ],
      }),
    ).toEqual([file]);
  });
});

describe("filesToImageAttachments", () => {
  it("persists files as attachment metadata in order", async () => {
    const pngFile = new File([new Uint8Array([0, 1, 2, 3])], "first.png", {
      type: "image/png",
    });
    const typeLessFile = new File([new Uint8Array([4, 5, 6, 7])], "second", {
      type: "",
    });

    const attachments = await filesToImageAttachments([
      { file: pngFile, mimeType: "image/png" },
      { file: typeLessFile, mimeType: "image/png" },
    ]);

    expect(attachments).toEqual([
      {
        id: "att-1",
        mimeType: "image/png",
        storageType: "web-indexeddb",
        storageKey: "att-1",
        fileName: "first.png",
        byteSize: 4,
        createdAt: 1700000000001,
      },
      {
        id: "att-2",
        mimeType: "image/png",
        storageType: "web-indexeddb",
        storageKey: "att-2",
        fileName: "second",
        byteSize: 4,
        createdAt: 1700000000002,
      },
    ]);
  });

  it("handles large files without creating data URLs", async () => {
    const large = new File([new Uint8Array(4 * 1024 * 1024)], "large.png", {
      type: "image/png",
    });

    const [attachment] = await filesToImageAttachments([{ file: large, mimeType: "image/png" }]);

    expect(attachment?.storageType).toBe("web-indexeddb");
    expect(attachment?.byteSize).toBe(4 * 1024 * 1024);
  });
});

describe("readImagePasteWithDesktopFallback", () => {
  it("recovers a PNG when the paste event delivered no files", async () => {
    const results = await readImagePasteWithDesktopFallback([], async () => "iVBORw==");
    expect(results).toHaveLength(1);
    expect(results[0]?.file.name).toBe("pasted-image.png");
    expect(results[0]?.mimeType).toBe("image/png");
    expect(Array.from(new Uint8Array(await results[0]!.file.arrayBuffer()))).toEqual([
      137, 80, 78, 71,
    ]);
  });

  it("leaves normal images untouched and does not query the desktop clipboard twice", async () => {
    const file = new File(["image"], "paste.png", { type: "image/png" });
    const files = [{ file, mimeType: "image/png" }];
    await expect(
      readImagePasteWithDesktopFallback(files, async () => {
        throw new Error("should not run");
      }),
    ).resolves.toBe(files);
    await expect(readImagePasteWithDesktopFallback([], async () => null)).resolves.toEqual([]);
  });
});
