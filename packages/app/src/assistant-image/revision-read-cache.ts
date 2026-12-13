import type {
  ConditionalFileReadResult,
  FileReadResult,
} from "@getpaseo/client/internal/daemon-client";

type ImageReadClient = {
  readFile(cwd: string, path: string): Promise<FileReadResult>;
  readFileConditional?(
    cwd: string,
    path: string,
    options?: { ifRevision?: string },
  ): Promise<ConditionalFileReadResult>;
};

const MAX_ENTRIES = 64;
const MAX_BYTES = 24 * 1024 * 1024;

/**
 * Only share exact revision snapshots. The same authenticated client must ask the
 * daemon to revalidate the file before any cached bytes are used. Do not persist
 * workspace snapshots or index them independently of their connection identity.
 */
export function createRevisionImageReadCache(options?: { maxEntries?: number; maxBytes?: number }) {
  const entries = new Map<string, FileReadResult>();
  const inFlight = new Map<string, Promise<FileReadResult>>();
  const clients = new WeakMap<ImageReadClient, number>();
  let nextClient = 0;
  let bytes = 0;
  const maxEntries = options?.maxEntries ?? MAX_ENTRIES;
  const maxBytes = options?.maxBytes ?? MAX_BYTES;

  function discard(key: string) {
    const entry = entries.get(key);
    if (entry) bytes -= entry.bytes.byteLength;
    entries.delete(key);
  }

  function clientScope(client: ImageReadClient | null | undefined): number | null {
    if (!client) return null;
    let clientKey = clients.get(client);
    if (clientKey === undefined) {
      clientKey = ++nextClient;
      clients.set(client, clientKey);
    }
    return clientKey;
  }

  function read(
    client: ImageReadClient,
    cwd: string,
    path: string,
    serverId?: string,
    observedRevision?: string,
  ): Promise<FileReadResult> {
    if (!client.readFileConditional) return client.readFile(cwd, path);
    const readConditional = client.readFileConditional.bind(client);
    const key = JSON.stringify([clientScope(client), serverId ?? null, cwd, path]);
    const flightKey = JSON.stringify([key, observedRevision ?? null]);
    const active = inFlight.get(flightKey);
    if (active) return active;
    const cached = entries.get(key);

    const operation = (async (): Promise<FileReadResult> => {
      const incoming = await (cached?.revision
        ? readConditional(cwd, path, { ifRevision: cached.revision })
        : readConditional(cwd, path));
      if (
        incoming.status === "not_modified" && cached && incoming.revision &&
        cached.revision === incoming.revision && cached.kind === incoming.kind &&
        cached.mime === incoming.mime && cached.size === incoming.size && cached.path === incoming.path
      ) {
        const entry = entries.get(key);
        if (entry) {
          entries.delete(key);
          entries.set(key, entry);
        }
        return cached;
      }

      // A missing or contradictory conditional response must never expose cached bytes.
      discard(key);
      const file = incoming.status === "modified"
        ? stripStatus(incoming)
        : await client.readFile(cwd, path);
      if (
        file.kind === "image" && file.revision && file.bytes.byteLength > 0 &&
        file.bytes.byteLength <= maxBytes && maxEntries > 0
      ) {
        entries.set(key, file);
        bytes += file.bytes.byteLength;
        while (entries.size > maxEntries || bytes > maxBytes) {
          const oldest = entries.keys().next().value;
          if (oldest === undefined) break;
          discard(oldest);
        }
      }
      return file;
    })().catch((error: unknown) => {
      // Never fall back to locally held image bytes on a denial, disconnect, or missing file.
      discard(key);
      throw error;
    }).finally(() => {
      inFlight.delete(flightKey);
    });
    inFlight.set(flightKey, operation);
    return operation;
  }

  return { read, clientScope };
}

function stripStatus(incoming: Extract<ConditionalFileReadResult, { status: "modified" }>) {
  const { status: _status, ...file } = incoming;
  return file;
}

export const workspaceImageReadCache = createRevisionImageReadCache();
