import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { workspaceImageReadCache } from "@/assistant-image/revision-read-cache";
import { createAssistantImageAcquisitionCache } from "@/assistant-image/acquisition-cache";
import {
  retainAttachmentForGarbageCollection,
  retainPinnedUploadAttachmentId,
} from "@/attachments/gc-retention";
import { findExistingAttachment, persistAttachmentFromBytes } from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";
import { buildDaemonUploadAttachmentId, generateAttachmentId } from "@/attachments/utils";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";
import type { DaemonUploadedImageAttachment } from "@/types/stream";

const uploadedImageCache = createAssistantImageAcquisitionCache<AttachmentMetadata>({
  capacity: 200,
  onRetain: (attachment) => retainAttachmentForGarbageCollection(attachment.id),
});

function buildCacheKey(serverId: string | undefined, image: DaemonUploadedImageAttachment): string {
  return [serverId ?? "local", image.id, image.path].join("\u0000");
}

/**
 * Loads a daemon-stored uploaded image through `client.readFile` (binary chunked stream),
 * persists it into the local attachment store, and retains it in a bounded LRU cache so
 * timeline reloads and cross-device views render thumbnails and lightbox previews cleanly.
 */
export function useDaemonUploadedImage(input: {
  image: DaemonUploadedImageAttachment;
  client?: (Pick<DaemonClient, "readFile"> &
    Partial<Pick<DaemonClient, "getConnectionState" | "subscribeConnectionStatus">>) | null;
  serverId?: string;
}): AttachmentMetadata | null {
  const { image, client, serverId } = input;
  const cacheKey = JSON.stringify([workspaceImageReadCache.clientScope(client), buildCacheKey(serverId, image)]);
  const subscribe = useCallback(
    (notify: () => void) => client?.subscribeConnectionStatus?.(notify) ?? (() => {}),
    [client],
  );
  const getConnected = useCallback(
    () => Boolean(client && (!client.getConnectionState ||
      client.getConnectionState().status === "connected")),
    [client],
  );
  const connected = useSyncExternalStore(subscribe, getConnected, getConnected);
  const [resolved, setResolved] = useState<{ key: string; metadata: AttachmentMetadata } | null>(
    null,
  );

  useEffect(() => {
    if (!client || !connected) {
      return;
    }
    const target = resolveFilePreviewReadTarget({ path: image.path });
    if (!target) {
      return;
    }

    let cancelled = false;
    // Only daemon-assigned immutable uploads have a stable cross-reload local identity.
    // A generic or mismatched path never gets an identity based on a different upload.
    const sourceParts = image.path.replace(/\\/g, "/").split("/");
    const stableUpload = Boolean(
      serverId && /^[A-Za-z0-9_-]+$/.test(serverId) && /^[A-Za-z0-9_-]+$/.test(image.id) &&
      sourceParts.at(-3) === "uploads" && sourceParts.at(-2) === image.id &&
      sourceParts.at(-1) === image.fileName,
    );
    const localId = stableUpload ? buildDaemonUploadAttachmentId(serverId, image.id) : generateAttachmentId();
    const retained = uploadedImageCache.acquireRetained(cacheKey, async () => {
      const existing = stableUpload ? await findExistingAttachment({
        id: localId,
        mimeType: image.mimeType,
        fileName: image.fileName,
      }) : null;
      if (
        existing &&
        image.size > 0 && existing.byteSize === image.size
      ) {
        void retainPinnedUploadAttachmentId(existing.id);
        return existing;
      }
      const file = await client.readFile(target.cwd, target.path);
      const persisted = await persistAttachmentFromBytes({
        id: localId,
        bytes: file.bytes,
        mimeType: image.mimeType || file.mime,
        fileName: image.fileName,
      });
      if (stableUpload) void retainPinnedUploadAttachmentId(persisted.id);
      return persisted;
    });

    void retained.promise
      .then((metadata) => {
        if (!cancelled) {
          setResolved({ key: cacheKey, metadata });
        }
        return undefined;
      })
      .catch((error) => {
        if (!cancelled) console.warn("[attachments] Failed to load uploaded user message image", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
      });

    return () => {
      cancelled = true;
      retained.release();
    };
  }, [
    cacheKey,
    client,
    connected,
    image.fileName,
    image.id,
    image.mimeType,
    image.path,
    image.size,
    serverId,
  ]);

  return resolved?.key === cacheKey ? resolved.metadata : null;
}
