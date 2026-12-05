import { ipcMain, type IpcMainInvokeEvent } from "electron";
import log from "electron-log/main";
import { defaultDesktopAttachmentManager, type DesktopAttachmentManager } from "./attachments.js";

export function registerAttachmentIpc(
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean,
  attachments: DesktopAttachmentManager = defaultDesktopAttachmentManager,
) {
  const handlers = {
    write_attachment_base64: attachments.writeAttachmentBase64,
    write_attachment_bytes: attachments.writeAttachmentBytes,
    copy_attachment_file: attachments.copyAttachmentFileToManagedStorage,
    read_file_base64: attachments.readManagedFileBase64,
    delete_attachment_file: attachments.deleteManagedAttachmentFile,
    garbage_collect_attachment_files: attachments.garbageCollectManagedAttachmentFiles,
  };
  ipcMain.handle("paseo:attachments:invoke", async (event, method: unknown, args: unknown) => {
    if (!isTrustedSender(event))
      throw Error("Attachment commands require the Neko Agent application frame.");
    if (typeof method !== "string" || !Object.hasOwn(handlers, method))
      throw Error("Unknown attachment command.");
    if (typeof args !== "object" || args === null || Array.isArray(args))
      throw Error("Attachment command arguments must be an object.");
    const command = method as keyof typeof handlers;
    const startedAt = Date.now();
    const senderId = event.sender.id;
    const trace =
      command !== "garbage_collect_attachment_files" && command !== "delete_attachment_file";
    if (trace) log.info("[AttachmentPipeline] Native started", { command, senderId });
    try {
      const value = await handlers[command](args, senderId);
      if (trace)
        log.info("[AttachmentPipeline] Native completed", {
          command,
          senderId,
          elapsedMs: Date.now() - startedAt,
        });
      return value;
    } catch (error) {
      if (trace)
        log.warn("[AttachmentPipeline] Native failed", {
          command,
          senderId,
          elapsedMs: Date.now() - startedAt,
        });
      throw error;
    }
  });
}
