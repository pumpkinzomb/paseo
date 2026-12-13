import { Image } from "react-native";
import { isWeb } from "@/constants/platform";
import { useMemo, useEffect, useId, useRef, useState } from "react";
import { useFetchQueries } from "@/data/query";
import { createAssistantImageFileAcquisition } from "@/assistant-image/file-acquisition";
import { workspaceImageReadCache } from "@/assistant-image/revision-read-cache";
import {
  persistAttachmentFromBytes,
  resolveAttachmentPreviewUrl,
  releaseAttachmentPreviewUrl,
} from "@/attachments/service";
import { createAssistantImageAcquisitionCache } from "@/assistant-image/acquisition-cache";
import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import { resolveAssistantImageSource } from "@/utils/assistant-image-source";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AttachmentMetadata } from "@/attachments/types";
import { resolveMarkdownPreviewImageSource } from "./image-source";
import { prepareMarkdownSource, type MarkdownDestinations } from "./source";
import { decodeMarkdownImage, getMarkdownImageStatus } from "./image-decoding";

type StoredPreview = { kind: "stored"; uri: string; attachment: AttachmentMetadata; storedKey: string };
type RasterBytes = { kind: "bytes"; blob: Blob };
type FilePreview = StoredPreview | RasterBytes;

let nextUnversionedPreview = 0;
const urls = createAssistantImageAcquisitionCache<StoredPreview>({
  capacity: 500,
  onRetain: ({ uri, attachment }) => {
    const release = retainAttachmentForGarbageCollection(attachment.id);
    return () => {
      release();
      void releaseAttachmentPreviewUrl({ attachment, url: uri });
    };
  },
});

/** Own browser object URLs only while this mounted message references them. */
function useMarkdownObjectUrls(entries: readonly { key: string; blob: Blob }[]) {
  const owned = useRef(new Map<string, { blob: Blob; uri: string }>());
  const [current, setCurrent] = useState<ReadonlyMap<string, string>>(() => new Map());
  useEffect(() => {
    const wanted = new Map(entries.map(({ key, blob }) => [key, blob]));
    let changed = false;
    for (const [key, entry] of owned.current) {
      if (wanted.get(key) === entry.blob) continue;
      URL.revokeObjectURL(entry.uri);
      owned.current.delete(key);
      changed = true;
    }
    for (const [key, blob] of wanted) {
      if (owned.current.has(key)) continue;
      owned.current.set(key, { blob, uri: URL.createObjectURL(blob) });
      changed = true;
    }
    if (changed) setCurrent(new Map([...owned.current].map(([key, { uri }]) => [key, uri])));
  }, [entries]);
  useEffect(
    () => () => {
      for (const { uri } of owned.current.values()) URL.revokeObjectURL(uri);
      owned.current.clear();
    },
    [],
  );
  return current;
}

export interface MarkdownImageContext {
  client?: (Pick<DaemonClient, "readFile"> & Partial<Pick<DaemonClient, "readFileConditional">>) | null;
  workspaceRoot?: string;
  serverId?: string;
  filePath?: string;
}

export function useMarkdownSource(
  text: string,
  context: MarkdownImageContext,
  links: {
    commandNames?: ReadonlySet<string>;
    forgeReferencePattern?: string;
    destinations?: MarkdownDestinations;
  } = {},
  /** Identity of this occurrence's image acquisitions. Defaults to one per call site. */
  occurrence?: string,
) {
  const ownOccurrence = useId();
  const occurrenceKey = occurrence ?? ownOccurrence;
  const clientScope = workspaceImageReadCache.clientScope(context.client);
  const { commandNames, forgeReferencePattern, destinations = "host" } = links;
  const httpsOnly = destinations === "https";
  const workspaceRoot = httpsOnly ? undefined : context.workspaceRoot;
  const prepared = useMemo(
    () =>
      prepareMarkdownSource(text, workspaceRoot, {
        supportsSvg: isWeb,
        commandNames,
        forgeReferencePattern,
        destinations,
      }),
    [text, workspaceRoot, commandNames, forgeReferencePattern, destinations],
  );
  const sources = [...new Set(prepared.images.map((image) => image.source))];
  const acquisitions = sources.map((source) => {
    if (httpsOnly) return null;
    const resolved = resolveMarkdownPreviewImageSource({
      source,
      markdownPath: context.filePath ?? "",
      workspaceRoot: context.workspaceRoot,
    });
    return createAssistantImageFileAcquisition({
      port: context.client
        ? {
            readFile: (cwd, path) => workspaceImageReadCache.read(context.client!, cwd, path, context.serverId),
            persist: persistAttachmentFromBytes,
          }
        : null,
      resolution: resolved
        ? resolveAssistantImageSource({ source: resolved, workspaceRoot: context.workspaceRoot })
        : null,
      serverId: context.serverId,
      occurrenceKey,
      unavailableMessage: "Image unavailable",
    });
  });
  const results = useFetchQueries<FilePreview>(
    acquisitions.map((acquisition, index) => ({
      queryKey: ["markdownImage", clientScope, acquisition?.key ?? sources[index]],
      // A host that hasn't connected yet has no client. Its images stay pending until it does: the
      // key doesn't change when the client arrives, so a read that already failed would not run
      // again. Markdown with no host has no client to wait for and falls back to its alt text.
      enabled: acquisition !== null && (context.client != null || !context.serverId),
      refetchOnReconnect: true,
      immutableWhen: () => true,
      dataShape: "value",
      gcTime: 0,
      queryFn: async () => {
        if (!acquisition) throw new Error("No image acquisition");
        if (isWeb) {
          // The daemon already delivered the image. Display these bytes
          // without writing a duplicate through the desktop bridge or IDB.
          const file = await acquisition.read();
          const bytes = new Uint8Array(file.bytes.byteLength);
          bytes.set(file.bytes);
          return { kind: "bytes", blob: new Blob([bytes], { type: file.mime }) };
        }
        const file = await acquisition.read();
        const storedKey = file.revision
          ? JSON.stringify([clientScope, acquisition.key, file.revision])
          : JSON.stringify([acquisition.key, "unversioned", nextUnversionedPreview++]);
        return urls.acquire(storedKey, async () => {
          const attachment = await acquisition.locate(file);
          const uri = await resolveAttachmentPreviewUrl(attachment);
          return { kind: "stored", attachment, uri, storedKey };
        });
      },
    })),
  );
  useEffect(() => {
    const releases = results.flatMap((result, index) => {
      const acquisition = acquisitions[index];
      if (result.data?.kind !== "stored" || !acquisition || !result.data.storedKey) return [];
      const value = result.data;
      return [urls.acquireRetained(result.data.storedKey, async () => value).release];
    });
    return () => releases.forEach((release) => release());
  }, [results, acquisitions]);
  const objectUrls = useMarkdownObjectUrls(
    results.flatMap(({ data }, index) => {
      const key = acquisitions[index]?.key;
      return data?.kind === "bytes" && key ? [{ key, blob: data.blob }] : [];
    }),
  );
  const resolved = new Map<string, string>();
  results.forEach(({ data }, index) => {
    const key = acquisitions[index]?.key;
    const uri = data?.kind === "stored" ? data.uri : key ? objectUrls.get(key) : undefined;
    if (uri) resolved.set(sources[index]!, uri);
  });
  const displayUrls = sources.map(
    (source) =>
      resolved.get(source) ?? (/^(https?:|data:|blob:)/i.test(source) ? source : undefined),
  );
  const decoded = useFetchQueries(
    displayUrls.map((uri, index) => ({
      queryKey: ["markdownImageDecode", occurrenceKey, uri ?? sources[index]],
      refetchOnReconnect: true,
      enabled: uri !== undefined,
      immutableWhen: () => true,
      dataShape: "value",
      gcTime: 0,
      queryFn: () => {
        if (!uri) throw new Error("No image URL to decode");
        return decodeMarkdownImage(uri, Image.getSize);
      },
    })),
  );
  const statuses = sources.map((_source, index) =>
    getMarkdownImageStatus({
      canAcquire: acquisitions[index] !== null,
      url: displayUrls[index],
      acquisitionFailed: results[index].isError,
      decodeFailed: decoded[index].isError,
      decoded: decoded[index].data === true,
    }),
  );
  const unavailableImages = new Set(
    sources.filter((_source, index) => statuses[index] === "unavailable"),
  );
  const pendingImages = new Set(sources.filter((_source, index) => statuses[index] === "pending"));
  return {
    markdown: prepared.render(resolved, unavailableImages, pendingImages),
    linkRecognition: prepared.linkRecognition,
    linkSource: prepared.linkSource,
    imageSources: Object.fromEntries([...resolved].map(([source, url]) => [url, source])),
  };
}
