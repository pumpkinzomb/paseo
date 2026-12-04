type AttachmentOperation =
  | "initialize-store"
  | "read-native-clipboard-image"
  | "read-image-bytes"
  | "save-image-bytes"
  | "save-image-base64"
  | "copy-picked-file"
  | "read-managed-file";

const SLOW_ATTACHMENT_OPERATION_MS = 8_000;

/** Diagnose the stage, not clipboard bytes, filenames, paths or draft contents. */
export async function traceAttachmentOperation<T>(
  operation: AttachmentOperation,
  action: () => Promise<T>,
): Promise<T> {
  let wasSlow = false;
  const timer = setTimeout(() => {
    wasSlow = true;
    console.warn("[AttachmentPipeline] Pending", operation);
  }, SLOW_ATTACHMENT_OPERATION_MS);
  try {
    const value = await action();
    if (wasSlow) console.info("[AttachmentPipeline] Recovered", operation);
    return value;
  } catch (error) {
    console.warn("[AttachmentPipeline] Failed", operation);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
