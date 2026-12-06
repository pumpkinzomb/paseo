import type { AttachmentMetadata, AttachmentStore } from "@/attachments/types";
import { describe, expect, it, vi } from "vitest";
import { routeDesktopAttachments } from "./renderer-image-store";

function fixture(storageType: AttachmentMetadata["storageType"]) {
  const attachment: AttachmentMetadata = {
    id: storageType, storageType, storageKey: storageType, mimeType: "image/png",
    byteSize: 3, createdAt: 0, fileName: "capture.png",
  };
  return {
    attachment,
    store: {
      storageType, save: vi.fn(async () => attachment), encodeBase64: vi.fn(async () => "YWJj"),
      readBytes: vi.fn(async () => Uint8Array.of(97, 98, 99)),
      resolvePreviewUrl: vi.fn(async () => "blob:test"), releasePreviewUrl: vi.fn(async () => {}),
      delete: vi.fn(async () => {}), garbageCollect: vi.fn(async () => {}),
    } satisfies AttachmentStore,
  };
}

describe("desktop clipboard storage routing", () => {
  it("keeps all forms of pasted bytes away from a stalled native attachment bridge", async () => {
    const desktop = fixture("desktop-file");
    const renderer = fixture("web-indexeddb");
    desktop.store.save.mockImplementation(() => new Promise(() => {}));
    const store = routeDesktopAttachments(desktop.store, renderer.store);
    for (const source of [
      { kind: "blob", blob: new Blob(["abc"], { type: "image/png" }) },
      { kind: "data_url", dataUrl: "data:image/png;base64,YWJj" },
      { kind: "bytes", bytes: Uint8Array.of(97, 98, 99) },
    ] as const) {
      await expect(store.save({ source })).resolves.toEqual(renderer.attachment);
    }
    expect(desktop.store.save).not.toHaveBeenCalled();
  });

  it("keeps older drafts and file picker paths on the desktop store", async () => {
    const desktop = fixture("desktop-file");
    const renderer = fixture("web-indexeddb");
    const store = routeDesktopAttachments(desktop.store, renderer.store);
    await expect(store.save({ source: { kind: "file_uri", uri: "file:///capture.png" } })).resolves
      .toEqual(desktop.attachment);
    for (const { attachment, store: backing } of [desktop, renderer]) {
      const input = { attachment };
      const preview = { attachment, url: "blob:test" };
      await store.encodeBase64(input);
      await expect(store.readBytes(input)).resolves.toEqual(Uint8Array.of(97, 98, 99));
      await store.resolvePreviewUrl(input);
      await store.releasePreviewUrl?.(preview);
      await store.delete(input);
      expect(backing.encodeBase64).toHaveBeenCalledWith(input);
      expect(backing.readBytes).toHaveBeenCalledWith(input);
      expect(backing.resolvePreviewUrl).toHaveBeenCalledWith(input);
      expect(backing.releasePreviewUrl).toHaveBeenCalledWith(preview);
      expect(backing.delete).toHaveBeenCalledWith(input);
    }
  });
});
