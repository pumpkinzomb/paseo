import { getMimeTypeFromPath } from "@/attachments/file-types";
export interface SelectedFile {
  fileName: string;
  mimeType: string;
  readBytes(): Promise<Uint8Array>;
}

export function selectedFileFromWebFile(file: File): SelectedFile {
  return {
    fileName: file.name,
    mimeType: file.type || getMimeTypeFromPath(file.name),
    readBytes: async () => new Uint8Array(await file.arrayBuffer()),
  };
}

export { readDesktopFileBytes } from "./read-desktop-file-bytes";
