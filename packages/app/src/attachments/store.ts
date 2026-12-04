import { getDesktopHost, isElectronRuntime } from "@/desktop/host";
import { traceAttachmentOperation } from "@/attachments/operation-diagnostics";
import type { AttachmentStore } from "@/attachments/types";
import { isWeb } from "@/constants/platform";

let attachmentStorePromise: Promise<AttachmentStore> | null = null;

async function createAttachmentStore(): Promise<AttachmentStore> {
  if (isWeb) {
    if (isElectronRuntime()) {
      const { createDesktopAttachmentStore } =
        await import("../desktop/attachments/desktop-attachment-store");
      const { createDesktopAttachmentBridge } =
        await import("../desktop/attachments/desktop-attachment-bridge");
      const desktop = createDesktopAttachmentStore(createDesktopAttachmentBridge());
      if (getDesktopHost()?.platform !== "darwin") return desktop;
      const { createIndexedDbAttachmentStore } = await import("./web/indexeddb-attachment-store");
      const { routeDesktopAttachments } = await import("../desktop/attachments/renderer-image-store");
      // Protect in-flight drafts in other Electron windows using the same origin.
      return routeDesktopAttachments(
        desktop,
        createIndexedDbAttachmentStore({ recentAttachmentGraceMs: 10 * 60 * 1000 }),
      );
    }

    const { createIndexedDbAttachmentStore } = await import("./web/indexeddb-attachment-store");
    return createIndexedDbAttachmentStore();
  }

  const { createNativeFileAttachmentStore } = await import("./native/native-file-attachment-store");
  return createNativeFileAttachmentStore();
}

export async function getAttachmentStore(): Promise<AttachmentStore> {
  if (!attachmentStorePromise) {
    const initializing = traceAttachmentOperation("initialize-store", createAttachmentStore);
    attachmentStorePromise = initializing;
    void initializing.catch(() => {
      // A rejected initialization is not a store. Let the next user action retry
      // the setup, but do not replace a successful or explicitly injected store.
      if (attachmentStorePromise === initializing) attachmentStorePromise = null;
    });
  }
  return await attachmentStorePromise;
}

/** Test-only hook to inject a deterministic store implementation. */
export function __setAttachmentStoreForTests(store: AttachmentStore | null): void {
  attachmentStorePromise = store ? Promise.resolve(store) : null;
}
