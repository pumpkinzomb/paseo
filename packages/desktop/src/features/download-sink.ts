import { randomUUID } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

// The renderer never supplies a filesystem path. Only publish after every byte is on disk.
export async function openDownloadSink(destination: string, total: number) {
  if (!Number.isSafeInteger(total) || total <= 0) throw Error("Invalid download size");
  const temp = join(dirname(destination), ".neko-" + randomUUID() + ".part");
  const file = await open(temp, "wx", 0o600);
  let offset = 0;
  let closed = false;
  let busy = false;
  async function abort() {
    if (closed) return;
    closed = true;
    await file.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
  }
  return {
    abort,
    async write(position: number, bytes: Uint8Array) {
      if (
        closed ||
        busy ||
        position !== offset ||
        !(bytes instanceof Uint8Array) ||
        !bytes.length ||
        bytes.length > 4 * 1024 * 1024 ||
        offset + bytes.length > total
      )
        throw Error("Invalid download chunk");
      busy = true;
      try {
        await file.writeFile(bytes);
        offset += bytes.byteLength;
      } catch (error) {
        await abort();
        throw error;
      } finally {
        busy = false;
      }
    },
    async finish() {
      if (closed || busy || offset !== total) throw Error("Incomplete download");
      busy = true;
      try {
        await file.sync();
        await file.close();
        if (closed) throw Error("Download cancelled");
        await rename(temp, destination);
        closed = true;
      } catch (error) {
        await abort();
        throw error;
      } finally {
        busy = false;
      }
    },
  };
}
