import type { AttachmentMetadata, AttachmentStore } from "@/attachments/types";

/**
 * Bytes that are already in the renderer do not need Electron's native
 * filesystem bridge. Keep existing on-disk drafts readable and continue to
 * use the native picker for file paths.
 */
export function routeDesktopAttachments(
  desktop: AttachmentStore,
  renderer: AttachmentStore,
): AttachmentStore {
  function forAttachment(attachment: AttachmentMetadata) {
    return attachment.storageType === "web-indexeddb" ? renderer : desktop;
  }
  return {
    storageType: desktop.storageType,
    save: (input) => (input.source.kind === "file_uri" ? desktop : renderer).save(input),
    encodeBase64: (input) => forAttachment(input.attachment).encodeBase64(input),
    readBytes: (input) => forAttachment(input.attachment).readBytes(input),
    resolvePreviewUrl: (input) => forAttachment(input.attachment).resolvePreviewUrl(input),
    releasePreviewUrl: async (input) => {
      await forAttachment(input.attachment).releasePreviewUrl?.(input);
    },
    delete: (input) => forAttachment(input.attachment).delete(input),
    async garbageCollect(input) {
      // Do not delay Chromium cleanup behind a stalled native operation.
      await Promise.all([renderer.garbageCollect(input), desktop.garbageCollect(input)]);
    },
  };
}
