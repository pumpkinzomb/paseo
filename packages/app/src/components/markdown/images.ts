import { Image } from "react-native";
import { isWeb } from "@/constants/platform";
import { useMemo, useEffect, useId, useRef, useState } from "react";
import { useFetchQueries } from "@/data/query";
import { createAssistantImageFileAcquisition } from "@/assistant-image/file-acquisition";
import { workspaceImageReadCache } from "@/assistant-image/revision-read-cache";
import { parseRasterImageDimensions } from "@/assistant-image/raster-dimensions";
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
import type { MarkdownMatcherPattern } from "@/markdown-matchers/pattern";
import {
  prepareMarkdownSource,
  type MarkdownDestinations,
  type PreparedMarkdownSource,
} from "./source";
import { decodeMarkdownImage, getMarkdownImageStatus } from "./image-decoding";
import { useMarkdownOccurrenceContext } from "./occurrence-context";

type FilePreview =
  | (AcquiredMarkdownImage & { kind: "stored"; storedKey: string })
  | { kind: "bytes"; blob: Blob; preDecoded: boolean };
let nextUnversionedPreview = 0;

interface AcquiredMarkdownImage {
  uri: string;
  attachment: AttachmentMetadata;
  preDecoded: boolean;
}

const EMPTY_IMAGE_SOURCES: Record<string, string> = Object.freeze({});

function retainAcquiredImage({ uri, attachment }: AcquiredMarkdownImage) {
  const release = retainAttachmentForGarbageCollection(attachment.id);
  return () => {
    release();
    void releaseAttachmentPreviewUrl({ attachment, url: uri });
  };
}

const urls = createAssistantImageAcquisitionCache<AcquiredMarkdownImage>({
  capacity: 200,
  onRetain: retainAcquiredImage,
});

const ephemeralUrls = createAssistantImageAcquisitionCache<AcquiredMarkdownImage>({
  capacity: 64,
  onRetain: retainAcquiredImage,
  evictOnRelease: true,
});

export function retainEphemeralMarkdownOccurrence(scopeKey: string): () => void {
  return ephemeralUrls.retainScope(scopeKey);
}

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
  client?:
    | (Pick<DaemonClient, "readFileConditional"> & Partial<Pick<DaemonClient, "readFile">>)
    | null;
  workspaceRoot?: string;
  serverId?: string;
  filePath?: string;
  itemTimestampMs?: number;
}

type MarkdownReadClient = NonNullable<MarkdownImageContext["client"]>;
type CacheReadClient = Pick<DaemonClient, "readFile" | "readFileConditional">;
const cacheClients = new WeakMap<MarkdownReadClient, CacheReadClient>();

function toCacheClient(client: MarkdownImageContext["client"]): CacheReadClient | null {
  if (!client) return null;
  if (client.readFile) return client as CacheReadClient;
  const cached = cacheClients.get(client);
  if (cached) return cached;
  const compatible: CacheReadClient = {
    readFileConditional: client.readFileConditional.bind(client),
    async readFile(cwd, path) {
      const file = await client.readFileConditional(cwd, path);
      if (file.status !== "modified") throw new Error("Image unavailable");
      const { status: _status, ...data } = file;
      return data;
    },
  };
  cacheClients.set(client, compatible);
  return compatible;
}

export interface MarkdownSourceLinks {
  commandNames?: ReadonlySet<string>;
  forgeReferencePattern?: string;
  destinations?: MarkdownDestinations;
  /** Pass a stable array; a new one prepares the text again. */
  matcherPatterns?: readonly MarkdownMatcherPattern[];
}

export interface ResolvedMarkdownSource {
  markdown: string;
  linkRecognition: PreparedMarkdownSource["linkRecognition"];
  linkSource: PreparedMarkdownSource["linkSource"];
  isBuiltInLink: PreparedMarkdownSource["isBuiltInLink"];
  builtInLinkPattern: PreparedMarkdownSource["builtInLinkPattern"];
  imageSources: Record<string, string>;
}

export function usePreparedMarkdownSource(
  text: string,
  workspaceRoot: string | undefined,
  links: MarkdownSourceLinks = {},
  options?: { streaming?: boolean },
): PreparedMarkdownSource {
  const { commandNames, forgeReferencePattern, destinations = "host", matcherPatterns } = links;
  const resolvedWorkspaceRoot = destinations === "https" ? undefined : workspaceRoot;
  const streaming = options?.streaming === true;
  return useMemo(
    () =>
      prepareMarkdownSource(text, resolvedWorkspaceRoot, {
        supportsSvg: isWeb,
        commandNames,
        forgeReferencePattern,
        destinations,
        matcherPatterns,
        // Every reveal of a live reply is new text; caching them would push out settled messages.
        cache: !streaming,
      }),
    [
      text,
      resolvedWorkspaceRoot,
      commandNames,
      forgeReferencePattern,
      destinations,
      matcherPatterns,
      streaming,
    ],
  );
}

/** Fast path for image-free Markdown so callers skip TanStack query observers altogether. */
export function finalizeImageFreeMarkdownSource(
  prepared: PreparedMarkdownSource,
): ResolvedMarkdownSource {
  return {
    markdown: prepared.render(),
    linkRecognition: prepared.linkRecognition,
    linkSource: prepared.linkSource,
    isBuiltInLink: prepared.isBuiltInLink,
    builtInLinkPattern: prepared.builtInLinkPattern,
    imageSources: EMPTY_IMAGE_SOURCES,
  };
}

export function useResolvedMarkdownImages(
  prepared: PreparedMarkdownSource,
  context: MarkdownImageContext,
  destinations: MarkdownDestinations = "host",
  /** Identity of this occurrence's image acquisitions. Defaults to context or one per call site. */
  occurrence?: string,
  options?: { ephemeral?: boolean },
): ResolvedMarkdownSource {
  const ownOccurrence = useId();
  const occurrenceContext = useMarkdownOccurrenceContext();
  const explicitOccurrence = occurrence ?? occurrenceContext.occurrenceKey;
  const isEphemeral =
    options?.ephemeral === true ||
    explicitOccurrence === undefined ||
    occurrenceContext.ephemeral === true;
  const occurrenceKey = explicitOccurrence ?? ownOccurrence;
  const cacheClient = toCacheClient(context.client);
  const clientScope = workspaceImageReadCache.clientScope(cacheClient);
  const targetCache = isEphemeral ? ephemeralUrls : urls;
  useEffect(
    () => (isEphemeral ? retainEphemeralMarkdownOccurrence(occurrenceKey) : undefined),
    [isEphemeral, occurrenceKey],
  );
  const itemTimestampMs = context.itemTimestampMs ?? occurrenceContext.itemTimestampMs;
  const httpsOnly = destinations === "https";
  const sources = [...new Set(prepared.images.map((image) => image.source))];
  const acquisitions = sources.map((source) => {
    if (httpsOnly) return null;
    const resolved = resolveMarkdownPreviewImageSource({
      source,
      markdownPath: context.filePath ?? "",
      workspaceRoot: context.workspaceRoot,
    });
    return createAssistantImageFileAcquisition({
      port: cacheClient
        ? {
            readFileConditional: (cwd, path, readOptions) =>
              cacheClient.readFileConditional(cwd, path, readOptions),
            readImageBytes: (cwd, path) =>
              workspaceImageReadCache.read(cacheClient, cwd, path, context.serverId),
            persist: persistAttachmentFromBytes,
          }
        : null,
      resolution: resolved
        ? resolveAssistantImageSource({ source: resolved, workspaceRoot: context.workspaceRoot })
        : null,
      serverId: context.serverId,
      occurrenceKey,
      clientScope,
      itemTimestampMs,
      unavailableMessage: "Image unavailable",
    });
  });
  const results = useFetchQueries<FilePreview>(
    acquisitions.map((acquisition, index) => ({
      queryKey: ["markdownImage", clientScope, acquisition?.key ?? sources[index]],
      // A known host with no client stays pending rather than exposing a prior client's preview.
      // Markdown without a host falls back to alt text when the file cannot be read.
      enabled: acquisition !== null && (context.client != null || !context.serverId),
      immutableWhen: () => true,
      dataShape: "value",
      gcTime: 0,
      queryFn: async () => {
        if (!acquisition) throw new Error("No image acquisition");
        if (isWeb) {
          // Display the validated bytes without persisting a second workspace image copy.
          const file = await acquisition.read();
          const bytes = new Uint8Array(file.bytes.byteLength);
          bytes.set(file.bytes);
          return {
            kind: "bytes",
            blob: new Blob([bytes], { type: file.mime }),
            preDecoded: parseRasterImageDimensions(bytes) !== null,
          };
        }
        const { attachment, preDecoded, revision } = await acquisition.locate();
        const storedKey = revision
          ? JSON.stringify([clientScope, acquisition.key, revision])
          : JSON.stringify([clientScope, acquisition.key, "unversioned", nextUnversionedPreview++]);
        const preview = await targetCache.acquire(
          storedKey,
          async () => {
            const uri = await resolveAttachmentPreviewUrl(attachment);
            return { attachment, uri, preDecoded };
          },
          isEphemeral ? occurrenceKey : undefined,
        );
        return { ...preview, kind: "stored", storedKey };
      },
    })),
  );
  const retainedEntries = results.flatMap((result, index) => {
    const acquisition = acquisitions[index];
    if (result.data?.kind !== "stored" || !acquisition) return [];
    return [{ key: result.data.storedKey, value: result.data }];
  });
  const retainedSignature = retainedEntries
    .map((entry) => `${entry.key}\0${entry.value.uri}`)
    .join("\u0001");
  const retainedEntriesRef = useRef(retainedEntries);
  retainedEntriesRef.current = retainedEntries;
  useEffect(() => {
    const releases = retainedEntriesRef.current.map(
      ({ key, value }) =>
        targetCache.acquireRetained(key, async () => value, isEphemeral ? occurrenceKey : undefined)
          .release,
    );
    return () => releases.forEach((release) => release());
  }, [isEphemeral, occurrenceKey, retainedSignature, targetCache]);
  // Object URLs are owned by each mounted surface, independently of shared raster bytes.
  const objectUrls = useMarkdownObjectUrls(
    results.flatMap(({ data }, index) => {
      const key = acquisitions[index]?.key;
      return data?.kind === "bytes" && key ? [{ key, blob: data.blob }] : [];
    }),
  );
  const resolved = new Map<string, string>();
  const preDecodedFlags = sources.map(
    (_source, index) => results[index]?.data?.preDecoded === true,
  );
  results.forEach(({ data }, index) => {
    const key = acquisitions[index]?.key;
    const bytesUri = key ? objectUrls.get(key) : undefined;
    const uri = data?.kind === "stored" ? data.uri : bytesUri;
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
      enabled: uri !== undefined && !preDecodedFlags[index],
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
      decodeFailed: !preDecodedFlags[index] && decoded[index].isError,
      decoded:
        Boolean(displayUrls[index]) && (preDecodedFlags[index] || decoded[index].data === true),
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
    isBuiltInLink: prepared.isBuiltInLink,
    builtInLinkPattern: prepared.builtInLinkPattern,
    imageSources: Object.fromEntries([...resolved].map(([source, url]) => [url, source])),
  };
}

export function useMarkdownSource(
  text: string,
  context: MarkdownImageContext,
  links: MarkdownSourceLinks = {},
  /** Identity of this occurrence's image acquisitions. Defaults to context or one per call site. */
  occurrence?: string,
  options?: { ephemeral?: boolean; streaming?: boolean },
): ResolvedMarkdownSource {
  const prepared = usePreparedMarkdownSource(text, context.workspaceRoot, links, {
    streaming: options?.streaming,
  });
  return useResolvedMarkdownImages(prepared, context, links.destinations, occurrence, options);
}
