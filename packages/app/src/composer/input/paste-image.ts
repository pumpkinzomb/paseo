import { useLayoutEffect, useRef } from "react";
import type { ComposerEditingSession } from "@/composer/editing-session";
import { pasteLinkedClipboardText } from "@/composer/pasted-text";
import type { ImageAttachment } from "@/composer/types";
import { getDesktopHost } from "@/desktop/host";
import { isRasterImageFile } from "@/attachments/file-types";
import { getIsElectron } from "@/constants/platform";
import {
  collectImageFilesFromClipboardData,
  collectTransferredFiles,
  filesToImageAttachments,
  readImagePasteWithDesktopFallback,
} from "@/utils/image-attachments-from-files";

export interface ImagePasteOperation {
  signal: AbortSignal;
  finish(): void;
}

interface PasteEffectArgs {
  textarea: HTMLElement | null;
  editingSession?: ComposerEditingSession;
  serverId?: string;
  agentId?: string;
  disabled: boolean;
  isDictating: boolean;
  isRealtimeVoiceForCurrentAgent: boolean;
  onAddImages: ((images: ImageAttachment[]) => void) | undefined;
  onPasteFiles?: (files: File[]) => void;
  isConnected?: boolean;
  isSubmitLoading?: boolean;
  beginImagePaste?: () => ImagePasteOperation;
  onPasteError: (message: string) => void;
}

function shouldHandleImageOnly(event: ClipboardEvent, hasImage: boolean) {
  return hasImage && !event.clipboardData?.getData("text/plain");
}

function pasteOtherFiles(event: ClipboardEvent, current: PasteEffectArgs) {
  const genericFiles =
    current.isConnected && !current.isSubmitLoading && current.onPasteFiles && !getIsElectron()
      ? collectTransferredFiles(event.clipboardData).filter((file) => !isRasterImageFile(file))
      : [];
  if (genericFiles.length > 0) {
    event.preventDefault();
    current.onPasteFiles?.(genericFiles);
    return true;
  }
  return false;
}

function advertisesImage(event: ClipboardEvent) {
  return (
    Array.from(event.clipboardData?.types ?? []).some((type) => type.startsWith("image/")) ||
    Array.from(event.clipboardData?.items ?? []).some(
      (item) => item.kind === "file" && item.type.startsWith("image/"),
    ) ||
    Array.from(event.clipboardData?.files ?? []).some((file) => file.type.startsWith("image/"))
  );
}

export function usePasteEffect(args: PasteEffectArgs): void {
  const { textarea, editingSession, serverId, agentId } = args;
  const latest = useRef(args);
  const draft = useRef<object | null>(null);
  useLayoutEffect(() => {
    latest.current = args;
  });
  useLayoutEffect(() => {
    draft.current = {};
    return () => {
      draft.current = null;
    };
  }, [editingSession, serverId, agentId]);

  useLayoutEffect(() => {
    if (!textarea) return;

    const handlePaste = (event: ClipboardEvent) => {
      const current = latest.current;
      const target = draft.current;
      if (
        !target ||
        current.disabled ||
        current.isDictating ||
        current.isRealtimeVoiceForCurrentAgent
      )
        return;

      const imageFiles = collectImageFilesFromClipboardData(event.clipboardData);
      if (pasteOtherFiles(event, current) && !imageFiles.length) return;
      if (!current.onAddImages) return;
      const advertisedImage = advertisesImage(event);
      let readDesktopImage: (() => Promise<string | null>) | undefined;
      if (imageFiles.length === 0) {
        if (pasteLinkedClipboardText(textarea, event.clipboardData)) {
          event.preventDefault();
          return;
        }
        // Restrict native reads to a user paste with no usable image or text.
        if (!event.isTrusted || event.clipboardData?.getData("text/plain")) return;
        const desktop = getDesktopHost();
        if (desktop?.platform !== "darwin" || !desktop.clipboard) {
          if (advertisedImage) current.onPasteError("Could not read pasted image.");
          return;
        }
        readDesktopImage = desktop.clipboard.readImageForPaste;
      }
      if (shouldHandleImageOnly(event, imageFiles.length > 0 || advertisedImage))
        event.preventDefault();
      const operation = current.beginImagePaste?.();
      const stillCurrent = () => draft.current === target && operation?.signal.aborted !== true;

      // A rerender or textarea replacement is not a different draft. A host,
      // conversation or editing-session change must never inherit this paste.
      async function attachImages() {
        try {
          const files = await readImagePasteWithDesktopFallback(imageFiles, readDesktopImage);
          if (!stillCurrent()) return;
          if (files.length === 0) {
            if (advertisedImage) latest.current.onPasteError("Could not read pasted image.");
            return;
          }
          const attachments = await filesToImageAttachments(files);
          if (!stillCurrent()) return;
          if (attachments.length > 0) latest.current.onAddImages?.(attachments);
          if (attachments.length !== files.length) {
            latest.current.onPasteError("Could not save pasted image.");
          }
        } catch {
          if (stillCurrent()) latest.current.onPasteError("Could not read pasted image.");
        } finally {
          operation?.finish();
        }
      }
      void attachImages();
    };

    textarea.addEventListener("paste", handlePaste);
    return () => textarea.removeEventListener("paste", handlePaste);
  }, [textarea]);
}
