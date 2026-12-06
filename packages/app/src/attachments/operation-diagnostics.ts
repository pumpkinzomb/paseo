type AttachmentOperation =
  | "initialize-store"
  | "read-native-clipboard-image"
  | "read-image-bytes"
  | "save-image-bytes"
  | "save-image-base64"
  | "copy-picked-file"
  | "read-managed-file";

const SLOW_ATTACHMENT_OPERATION_MS = 8_000;
const ATTACHMENT_DEADLINE_MS = 45_000;

export class AttachmentOperationTimeout extends Error {
  constructor() {
    super("Timed out while preparing the attachment. Please try again.");
    this.name = "AttachmentOperationTimeout";
  }
}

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
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    deadlineTimer = setTimeout(
      () => reject(new AttachmentOperationTimeout()),
      ATTACHMENT_DEADLINE_MS,
    );
  });
  try {
    // Do not retry a filesystem write automatically. A late result belongs to
    // this abandoned attempt and must not appear in a later draft.
    const value = await Promise.race([action(), deadline]);
    if (wasSlow) console.info("[AttachmentPipeline] Recovered", operation);
    return value;
  } catch (error) {
    console.warn("[AttachmentPipeline] Failed", operation);
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(deadlineTimer);
  }
}
