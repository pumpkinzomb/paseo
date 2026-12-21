import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";
import { randomUUID } from "node:crypto";
import { openDownloadSink } from "./download-sink.js";

export function registerDownloads(trusted: (event: IpcMainInvokeEvent) => boolean) {
  interface Slot {
    sender: Electron.WebContents;
    sink: Awaited<ReturnType<typeof openDownloadSink>>;
    release: () => void;
  }
  const active = new Map<string, Slot>();
  function lookup(event: IpcMainInvokeEvent, id: string) {
    const slot = active.get(id);
    if (!trusted(event) || !slot || slot.sender !== event.sender) throw Error("Invalid download");
    return slot;
  }
  ipcMain.handle("neko:download:open", async (event, name: string, size: number) => {
    if (!trusted(event) || typeof name !== "string") throw Error("Invalid download");
    const sender = event.sender;
    const win = BrowserWindow.fromWebContents(sender);
    if (!win) throw Error("Missing download window");
    const suggested =
      name
        .replace(/[\\/:*?"<>|\p{Cc}]/gu, "_")
        .replace(/^\.+/u, "")
        .trim() || "download";
    const result = await dialog.showSaveDialog(win, {
      defaultPath: suggested,
      properties: ["showOverwriteConfirmation", "createDirectory"],
    });
    if (result.canceled || !result.filePath) return null;
    if (!trusted(event)) throw Error("Download window closed");
    const sink = await openDownloadSink(result.filePath, size);
    if (!trusted(event)) {
      await sink.abort();
      throw Error("Download window closed");
    }
    const id = randomUUID();
    function release() {
      active.delete(id);
      sender.off("destroyed", cancel);
      sender.off("render-process-gone", cancel);
      sender.off("did-navigate", cancel);
    }
    function cancel() {
      release();
      void sink.abort();
    }
    sender.once("destroyed", cancel);
    sender.once("render-process-gone", cancel);
    sender.once("did-navigate", cancel);
    active.set(id, { sender, sink, release });
    return id;
  });
  ipcMain.handle("neko:download:write", (event, id: string, position: number, bytes: Uint8Array) =>
    lookup(event, id).sink.write(position, bytes),
  );
  ipcMain.handle("neko:download:close", async (event, id: string, commit: boolean) => {
    const { sink, release } = lookup(event, id);
    try {
      if (commit === true) await sink.finish();
      else await sink.abort();
    } catch (error) {
      await sink.abort();
      throw error;
    } finally {
      release();
    }
  });
}
