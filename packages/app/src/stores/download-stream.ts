import { getDesktopHost } from "@/desktop/host";

export type ReadRange = (
  path: string,
  range: { offset: number; length: number; total: number; revision?: string },
) => Promise<{ bytes: Uint8Array; size: number; revision?: string }>;
export interface DownloadSink {
  write(offset: number, data: Uint8Array): Promise<void>;
  close(commit: boolean): Promise<void>;
}

export async function openDiskDownload(
  name: string,
  total: number,
): Promise<DownloadSink | null | undefined> {
  const dialog = getDesktopHost()?.dialog;
  if (dialog?.beginDownload && dialog.writeDownload && dialog.endDownload) {
    const { beginDownload, writeDownload, endDownload } = dialog;
    const id = await beginDownload(name, total);
    if (!id) return null;
    return {
      write: (offset, data) => writeDownload(id, offset, data),
      close: (commit) => endDownload(id, commit),
    };
  }
  const browser = globalThis as typeof globalThis & {
    showSaveFilePicker?: (opts: { suggestedName: string }) => Promise<{
      createWritable(): Promise<{
        write(data: Uint8Array): Promise<void>;
        close(): Promise<void>;
        abort(): Promise<void>;
      }>;
    }>;
  };
  if (!browser.showSaveFilePicker) return undefined;
  try {
    const handle = await browser.showSaveFilePicker({ suggestedName: name });
    const output = await handle.createWritable();
    return {
      write: (_, data) => output.write(data),
      close: (commit) => (commit ? output.close() : output.abort()),
    };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return null;
    throw error;
  }
}

export async function streamDownload(
  sink: DownloadSink,
  read: ReadRange,
  path: string,
  total: number,
  progress: (written: number) => void,
) {
  let revision: string | undefined;
  try {
    if (!Number.isSafeInteger(total) || total <= 0) throw Error("Invalid download size");
    for (let offset = 0; offset < total; ) {
      const length = Math.min(4 * 1024 * 1024, total - offset);
      const result = await read(path, { offset, length, total, revision });
      if (
        result.size !== length ||
        result.bytes.byteLength !== length ||
        !result.revision ||
        (revision && revision !== result.revision)
      )
        throw Error("File changed or transfer incomplete");
      revision = result.revision;
      await sink.write(offset, result.bytes);
      offset += length;
      progress(offset);
    }
    await sink.close(true);
  } catch (error) {
    await sink.close(false).catch(() => undefined);
    throw error;
  }
}
