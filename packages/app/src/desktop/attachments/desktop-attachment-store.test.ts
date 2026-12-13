import { describe, expect, it } from "vitest";
import { createDesktopAttachmentStore } from "./desktop-attachment-store";
import { createFakeDesktopAttachmentBridge } from "./test-utils/fake-desktop-attachment-bridge";

describe("desktop attachment store", () => {
  it("saves dropped file paths as desktop-file metadata", async () => {
    const fake = createFakeDesktopAttachmentBridge();
    const store = createDesktopAttachmentStore(fake.bridge);

    const attachment = await store.save({
      id: "att_1",
      mimeType: "image/png",
      source: {
        kind: "file_uri",
        uri: "file:///Users/test/Desktop/image.png",
      },
    });

    expect(fake.savedEntries).toEqual([
      {
        attachmentId: "att_1",
        path: "/managed/att_1.png",
        byteSize: 4,
        extension: ".png",
        source: { kind: "copy", sourcePath: "/Users/test/Desktop/image.png" },
      },
    ]);
    expect(attachment).toMatchObject({
      storageType: "desktop-file",
      storageKey: "/managed/att_1.png",
    });
  });

  it("saves data-url sources via desktop filesystem writes", async () => {
    const fake = createFakeDesktopAttachmentBridge();
    const store = createDesktopAttachmentStore(fake.bridge);

    await store.save({
      id: "att_2",
      source: {
        kind: "data_url",
        dataUrl: "data:image/png;base64,AAECAw==",
      },
    });

    expect(fake.savedEntries).toEqual([
      {
        attachmentId: "att_2",
        path: "/managed/att_2.png",
        byteSize: 4,
        extension: ".png",
        source: { kind: "base64", base64: "AAECAw==" },
      },
    ]);
  });

  it("passes actual clipboard or dropped Blob bytes through the same desktop byte write", async () => {
    const fake = createFakeDesktopAttachmentBridge();
    const store = createDesktopAttachmentStore(fake.bridge);
    const bytes = new Uint8Array([0, 1, 2, 3]);
    const attachment = await store.save({
      id: "blob",
      fileName: "Screenshot.png",
      source: { kind: "blob", blob: new Blob([bytes], { type: "image/png" }) },
    });
    expect(fake.savedEntries[0]?.source).toEqual({ kind: "bytes", bytes });
    expect(attachment).toMatchObject({ byteSize: 4, storageKey: "/managed/blob.png" });
  });

  it("rejects a failed clipboard or dropped file read without publishing an attachment", async () => {
    const fake = createFakeDesktopAttachmentBridge();
    const store = createDesktopAttachmentStore(fake.bridge);
    const error = new DOMException("test file is unreadable", "NotReadableError");
    const blob = new Blob(["fixture"], { type: "image/png" });
    Object.defineProperty(blob, "arrayBuffer", {
      value: async () => {
        throw error;
      },
    });
    await expect(store.save({ source: { kind: "blob", blob } })).rejects.toBe(error);
    expect(fake.savedEntries).toEqual([]);
  });

  it("saves raw byte sources via desktop filesystem writes", async () => {
    const fake = createFakeDesktopAttachmentBridge();
    const store = createDesktopAttachmentStore(fake.bridge);
    const bytes = new Uint8Array([0, 1, 2, 3]);

    const attachment = await store.save({
      id: "att_bytes",
      mimeType: "image/png",
      fileName: "inline.png",
      source: {
        kind: "bytes",
        bytes,
      },
    });

    expect(fake.savedEntries).toEqual([
      {
        attachmentId: "att_bytes",
        path: "/managed/att_bytes.png",
        byteSize: 4,
        extension: ".png",
        source: { kind: "bytes", bytes },
      },
    ]);
    expect(attachment).toMatchObject({
      id: "att_bytes",
      mimeType: "image/png",
      storageType: "desktop-file",
      storageKey: "/managed/att_bytes.png",
      fileName: "inline.png",
      byteSize: 4,
    });
  });

  it("delegates encode/preview/delete/gc to desktop command path", async () => {
    const fake = createFakeDesktopAttachmentBridge();
    const store = createDesktopAttachmentStore(fake.bridge);
    const attachment = {
      id: "att_3",
      mimeType: "image/jpeg",
      storageType: "desktop-file" as const,
      storageKey: "/managed/att_3.jpg",
      createdAt: Date.now(),
    };

    await store.encodeBase64({ attachment });
    await store.resolvePreviewUrl({ attachment });
    await store.releasePreviewUrl?.({ attachment, url: "blob:test" });
    await store.delete({ attachment });
    await store.garbageCollect({ referencedIds: new Set(["att_3"]) });

    expect(fake.readBase64Calls).toEqual(["/managed/att_3.jpg"]);
    expect(fake.resolvedPreviewUrls).toEqual([attachment]);
    expect(fake.releasedPreviewUrls).toEqual(["blob:test"]);
    expect(fake.deletedPaths).toEqual(["/managed/att_3.jpg"]);
    expect(fake.garbageCollections).toEqual([{ referencedIds: ["att_3"] }]);
  });

  it("finds an existing saved attachment without reading its bytes", async () => {
    const fake = createFakeDesktopAttachmentBridge();
    const store = createDesktopAttachmentStore(fake.bridge);

    await expect(store.find?.({ id: "att_missing", mimeType: "image/png" })).resolves.toBeNull();

    await store.save({
      id: "att_saved",
      mimeType: "image/png",
      fileName: "saved.png",
      source: { kind: "bytes", bytes: new Uint8Array([1, 2, 3, 4]) },
    });

    await expect(
      store.find?.({ id: "att_saved", mimeType: "image/png", fileName: "saved.png" }),
    ).resolves.toMatchObject({
      id: "att_saved",
      storageType: "desktop-file",
      storageKey: "/managed/att_saved.png",
      byteSize: 4,
    });
    expect(fake.readBase64Calls).toEqual([]);
  });
});
