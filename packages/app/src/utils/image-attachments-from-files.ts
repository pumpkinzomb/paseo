import { traceAttachmentOperation } from "@/attachments/operation-diagnostics";
import type { AttachmentMetadata } from "@/attachments/types";
import { persistAttachmentFromBlob } from "@/attachments/service";
import { resolveRasterImageMimeType } from "@/attachments/file-types";

export interface ClipboardItemLike {
  kind?: string;
  type?: string;
  getAsFile?: () => File | null;
}

export interface ClipboardDataLike {
  items?: ArrayLike<ClipboardItemLike> | null;
  files?: ArrayLike<File> | null;
}

export type ImageAttachmentFromFile = AttachmentMetadata;

export interface ClipboardImageFile {
  file: File;
  mimeType: string;
}

// Chromium can expose file payloads via either representation. Prefer the actual
// FileList when present so the same payload is not attached twice.
export function collectTransferredFiles(data?: ClipboardDataLike | null): File[] {
  const files = Array.from(data?.files ?? []);
  if (files.length > 0) return files;
  return Array.from(data?.items ?? []).flatMap((item) => {
    if (item.kind !== "file") return [];
    const file = item.getAsFile?.();
    return file ? [file] : [];
  });
}

function asImage(file: File, itemType?: string): ClipboardImageFile[] {
  if (file.size === 0) return [];
  const mimeType = resolveRasterImageMimeType({
    mimeType: file.type || itemType,
    path: file.name,
  });
  return mimeType ? [{ file, mimeType }] : [];
}

export function collectImageFilesFromClipboardData(
  clipboardData?: ClipboardDataLike | null,
): ClipboardImageFile[] {
  const files = Array.from(clipboardData?.files ?? []).flatMap((file) => asImage(file));
  if (files.length > 0) return files;

  return Array.from(clipboardData?.items ?? []).flatMap((item) => {
    if (item.kind !== "file") return [];
    const file = item.getAsFile?.();
    return file ? asImage(file, item.type) : [];
  });
}

export async function readImagePasteWithDesktopFallback(
  files: ClipboardImageFile[],
  readDesktopImage?: () => Promise<string | null>,
): Promise<ClipboardImageFile[]> {
  if (files.length > 0 || !readDesktopImage) return files;
  const encoded = await traceAttachmentOperation("read-native-clipboard-image", readDesktopImage);
  if (!encoded) return [];
  const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
  const mimeType = "image/png";
  return [{ file: new File([bytes], "pasted-image.png", { type: mimeType }), mimeType }];
}

export async function filesToImageAttachments(
  files: readonly ClipboardImageFile[],
): Promise<ImageAttachmentFromFile[]> {
  const attachments = await Promise.all(
    files.map(async ({ file, mimeType }) => {
      try {
        return await persistAttachmentFromBlob({
          blob: file,
          mimeType,
          fileName: file.name,
        });
      } catch (error) {
        console.error("[attachments] Failed to persist file attachment", {
          fileName: file.name,
          error,
        });
        return null;
      }
    }),
  );

  return attachments.filter((entry): entry is ImageAttachmentFromFile => entry !== null);
}

export function collectImageFiles(files: readonly File[]): ClipboardImageFile[] {
  return files.flatMap((file) => asImage(file));
}
