import { traceAttachmentOperation } from "@/attachments/operation-diagnostics";
import type { PickedImageAttachmentInput } from "@/hooks/image-attachment-picker";

interface ClipboardImage {
  data: string;
}

export interface ClipboardImageReader {
  hasImageAsync: () => Promise<boolean>;
  getImageAsync: (options: { format: "png" }) => Promise<ClipboardImage | null>;
}

export async function readClipboardImage(
  clipboard: ClipboardImageReader,
): Promise<PickedImageAttachmentInput | null> {
  if (!(await clipboard.hasImageAsync())) {
    return null;
  }

  const image = await clipboard.getImageAsync({ format: "png" });
  if (!image) {
    return null;
  }

  return {
    source: { kind: "data_url", dataUrl: image.data },
    mimeType: "image/png",
    fileName: "clipboard.png",
  };
}

/** Read only after an explicit selection of the desktop paste command. */
export async function readDesktopClipboardImage(
  readImage: () => Promise<string | null>,
): Promise<PickedImageAttachmentInput | null> {
  const base64 = await traceAttachmentOperation("read-native-clipboard-image", readImage);
  if (!base64) return null;
  return {
    source: { kind: "data_url", dataUrl: `data:image/png;base64,${base64}` },
    mimeType: "image/png",
    fileName: "clipboard.png",
  };
}
