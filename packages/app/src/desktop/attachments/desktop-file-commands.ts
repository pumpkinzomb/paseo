import { getDesktopHost } from "@/desktop/host";
import { traceAttachmentOperation } from "@/attachments/operation-diagnostics";
import { invokeDesktopCommand } from "@/desktop/electron/invoke";

interface AttachmentFileResult {
  path: string;
  byteSize: number;
}

type DesktopAttachmentCommand =
  | "write_attachment_base64"
  | "write_attachment_bytes"
  | "copy_attachment_file"
  | "read_file_base64"
  | "delete_attachment_file"
  | "garbage_collect_attachment_files";

export async function invokeDesktopAttachmentCommand<T>(
  command: DesktopAttachmentCommand,
  args: Record<string, unknown>,
): Promise<T> {
  const attachments = getDesktopHost()?.attachments;
  // Compatibility for older preloads only. Never replay a timed-out write.
  if (!attachments) return await invokeDesktopCommand<T>(command, args);
  return (await attachments.invoke(command, args)) as T;
}

export async function writeDesktopAttachmentBase64(input: {
  attachmentId: string;
  base64: string;
  extension?: string | null;
}): Promise<AttachmentFileResult> {
  return await traceAttachmentOperation("save-image-base64", () =>
    invokeDesktopAttachmentCommand<AttachmentFileResult>("write_attachment_base64", {
      attachmentId: input.attachmentId,
      base64: input.base64,
      extension: input.extension ?? null,
    }),
  );
}

export async function writeDesktopAttachmentBytes(input: {
  attachmentId: string;
  bytes: Uint8Array;
  extension?: string | null;
}): Promise<AttachmentFileResult> {
  return await traceAttachmentOperation("save-image-bytes", () =>
    invokeDesktopAttachmentCommand<AttachmentFileResult>("write_attachment_bytes", {
      attachmentId: input.attachmentId,
      bytes: input.bytes,
      extension: input.extension ?? null,
    }),
  );
}

export async function copyDesktopAttachmentFile(input: {
  attachmentId: string;
  sourcePath: string;
  extension?: string | null;
}): Promise<AttachmentFileResult> {
  return await traceAttachmentOperation("copy-picked-file", () =>
    invokeDesktopAttachmentCommand<AttachmentFileResult>("copy_attachment_file", {
      attachmentId: input.attachmentId,
      sourcePath: input.sourcePath,
      extension: input.extension ?? null,
    }),
  );
}

export async function findDesktopAttachmentFile(input: {
  attachmentId: string;
  extension?: string | null;
  path?: string | null;
}): Promise<AttachmentFileResult | null> {
  return await invokeDesktopCommand<AttachmentFileResult | null>("find_attachment_file", {
    attachmentId: input.attachmentId,
    extension: input.extension ?? null,
    path: input.path ?? null,
  });
}

export async function deleteDesktopAttachmentFile(input: { path: string }): Promise<boolean> {
  return await invokeDesktopAttachmentCommand<boolean>("delete_attachment_file", {
    path: input.path,
  });
}

export async function garbageCollectDesktopAttachmentFiles(input: {
  referencedIds: readonly string[];
}): Promise<number> {
  return await invokeDesktopAttachmentCommand<number>("garbage_collect_attachment_files", {
    referencedIds: [...input.referencedIds],
  });
}
