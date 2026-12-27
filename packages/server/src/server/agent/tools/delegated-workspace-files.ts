import { workspaceLimits } from "@getpaseo/protocol/workspace-limits";
import { workspaceEntryAllowed, containsBinaryControls } from "./workspace-entry-policy.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { z } from "zod";
import type {
  DelegatedWorkspaceFilesQuerySchema,
  DelegatedWorkspaceFilesResultSchema,
} from "@getpaseo/protocol/messages";
import type { ProjectRegistry, WorkspaceRegistry } from "../../workspace-registry.js";

type Query = z.output<typeof DelegatedWorkspaceFilesQuerySchema>;
type Result = z.output<typeof DelegatedWorkspaceFilesResultSchema>;

const maxDirectoryEntries = workspaceLimits.directoryEntries;
// Bound the encoded MCP reply as well as the disk read.
const maxReplyBytes = workspaceLimits.pageEncodedBytes;
const encodedBytes = (value: string) => Buffer.byteLength(JSON.stringify(value)) - 2;
const maxPageNames = workspaceLimits.pageNames;
type FileStat = Awaited<ReturnType<typeof lstat>>;
const same = (a: FileStat, b: FileStat) => a.dev === b.dev && a.ino === b.ino;

async function pathChain(root: string, parts: string[]) {
  const physical = await realpath(root);
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || !same(rootInfo, await lstat(physical)))
    throw Error("Workspace root is not a physical directory.");
  const identity = [rootInfo];
  let path = physical;
  for (const [i, part] of parts.entries()) {
    path = join(path, part);
    const info = await lstat(path);
    if (
      info.dev !== rootInfo.dev ||
      info.isSymbolicLink() ||
      (!info.isDirectory() && !(i === parts.length - 1 && info.isFile()))
    )
      throw Error("Links and non-project filesystem entries are not readable.");
    identity.push(info);
  }
  return { path, identity, info: identity.at(-1)! };
}

// Keep at most one page plus lookahead. Hash the entire file so a cursor or an
// edit can never silently continue against another revision.
function pageWindow(startLine: number, startColumn: number) {
  let skipLines = startLine - 1;
  let skipChars = startColumn - 1;
  let text = "";
  const capacity = maxReplyBytes * 2 + 4;
  return {
    append(chunk: string) {
      if (text.length >= capacity) return;
      let index = 0;
      while (skipLines) {
        const next = chunk.indexOf("\n", index);
        if (next === -1) return;
        index = next + 1;
        skipLines--;
      }
      while (skipChars && index < chunk.length) {
        if (chunk[index] === "\n" || chunk[index] === "\r")
          throw Error("The column exceeds the line length.");
        index += chunk.codePointAt(index)! > 0xffff ? 2 : 1;
        skipChars--;
      }
      text += chunk.slice(index, index + capacity - text.length);
    },
    result() {
      if (skipChars) throw Error("The column exceeds the line length.");
      return text;
    },
  };
}

function decodeChunk(decoder: TextDecoder, chunk?: Uint8Array) {
  try {
    const text = decoder.decode(chunk, { stream: chunk !== undefined });
    if (!containsBinaryControls(text)) return text;
  } catch {
    // Invalid or incomplete UTF-8.
  }
  throw Error("Only UTF-8 text files are readable.");
}

async function readText(
  path: string,
  info: FileStat,
  assertStable: () => Promise<void>,
  query: Extract<Query, { kind: "read" }>,
  signal: AbortSignal,
): Promise<{ text: string; sha256: string }> {
  const maxTextBytes =
    query.startColumn === undefined ? workspaceLimits.fileBytes : workspaceLimits.readBytes;
  if (!info.isFile() || info.nlink !== 1 || info.size > maxTextBytes)
    throw Error(`Only regular text files up to ${maxTextBytes / 1024} KiB are readable.`);
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK)
    throw Error("This host cannot securely inspect project text files.");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!same(info, before) || !before.isFile() || before.nlink !== 1 || before.size > maxTextBytes)
      throw Error("The file changed during inspection.");
    await assertStable();
    const bytes = Buffer.alloc(Math.min(before.size + 1, 64 * 1024));
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const hash = createHash("sha256");
    const window = pageWindow(query.startLine, query.startColumn ?? 1);
    let length = 0;
    while (length <= before.size) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(
        bytes,
        0,
        Math.min(bytes.length, before.size + 1 - length),
        null,
      );
      if (!bytesRead) break;
      const chunk = bytes.subarray(0, bytesRead);
      hash.update(chunk);
      window.append(decodeChunk(decoder, chunk));
      length += bytesRead;
    }
    window.append(decodeChunk(decoder));
    const after = await file.stat();
    if (
      !same(before, after) ||
      before.size !== length ||
      after.size !== length ||
      after.nlink !== 1 ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    )
      throw Error("The file changed during inspection.");
    return { text: window.result(), sha256: hash.digest("hex") };
  } finally {
    await file.close();
  }
}

function textPage(
  { text, sha256 }: { text: string; sha256: string },
  relativePath: string,
  startLine: number,
): Result {
  const lines = text.split(/\r?\n/u);
  let end = 0;
  let clippedLine = false;
  let excerpt = "";
  let size = 0;
  while (end < lines.length && end < workspaceLimits.pageLines) {
    const line = lines[end]!;
    const length = encodedBytes(line) + (end === 0 ? 0 : 2);
    if (size + length > maxReplyBytes) {
      if (end !== 0) break;
      // Never split a UTF-8 code point; continue at the next line.
      for (const char of line) {
        const cost = encodedBytes(char);
        if (size + cost > maxReplyBytes) break;
        excerpt += char;
        size += cost;
      }
      clippedLine = true;
      end++;
      break;
    }
    excerpt += (end === 0 ? "" : "\n") + line;
    size += length;
    end++;
  }
  return {
    kind: "read",
    relativePath,
    startLine,
    text: excerpt,
    sha256,
    nextStartLine: end < lines.length ? startLine + end : null,
    clippedLine,
  };
}

function sanitizeFsError(error: unknown): never {
  if (error instanceof Error && "code" in error)
    throw Error("The selected project path is unavailable or changed.");
  throw error;
}

export async function resolveRegisteredReadRoot(
  deps: {
    projectRegistry: Pick<ProjectRegistry, "get">;
    workspaceRegistry: Pick<WorkspaceRegistry, "get">;
  },
  scope: { projectId: string; workspaceId: string },
) {
  const [project, workspace] = await Promise.all([
    deps.projectRegistry.get(scope.projectId),
    deps.workspaceRegistry.get(scope.workspaceId),
  ]);
  if (
    !project ||
    project.archivedAt !== null ||
    !workspace ||
    workspace.projectId !== scope.projectId ||
    workspace.archivedAt !== null ||
    workspace.background ||
    workspace.untrustedSource
  )
    throw Error("The exact delegated workspace must remain active and trusted.");
  // cwd may be a subfolder. Do not widen to a Git root.
  return workspace.cwd;
}

const readPin = (root: string, physical: string, stat: FileStat) =>
  JSON.stringify([root, physical, stat.dev, stat.ino]);

export async function resolvePinnedWorkspace(
  deps: Parameters<typeof resolveRegisteredReadRoot>[0],
  scope: Parameters<typeof resolveRegisteredReadRoot>[1],
) {
  const root = await resolveRegisteredReadRoot(deps, scope);
  const chain = await pathChain(root, []);
  if ((await resolveRegisteredReadRoot(deps, scope)) !== root)
    throw Error("The delegated workspace changed during approval.");
  const { dev, ino } = chain.info;
  return {
    root: chain.path,
    identity: { dev: Number(dev), ino: Number(ino) },
    pin: readPin(root, chain.path, chain.info),
  };
}

export async function captureDelegatedWorkspaceReadPin(
  deps: Parameters<typeof resolveRegisteredReadRoot>[0],
  scope: Parameters<typeof resolveRegisteredReadRoot>[1],
): Promise<string> {
  try {
    return (await resolvePinnedWorkspace(deps, scope)).pin;
  } catch (error) {
    sanitizeFsError(error);
  }
}

/**
 * Read only the exact registered workspace resolved by the destination daemon.
 * The trusted registry and current owner grant are checked again before returning.
 */
export async function inspectDelegatedWorkspaceFiles(
  deps: {
    projectRegistry: Pick<ProjectRegistry, "get">;
    workspaceRegistry: Pick<WorkspaceRegistry, "get">;
    managed?: boolean;
    assertGrant: () => string;
    signal: AbortSignal;
  },
  scope: { projectId: string; workspaceId: string },
  query: Query,
): Promise<Result> {
  const { relativePath } = query;
  const parts = relativePath === "" ? [] : relativePath.split("/");
  if (
    isAbsolute(relativePath) ||
    Buffer.byteLength(relativePath) > workspaceLimits.pathBytes ||
    parts.length > workspaceLimits.pathDepth ||
    parts.some((part) => !workspaceEntryAllowed(part, deps.managed))
  )
    throw Error("Use a visible path relative to the granted workspace.");
  const resolveRoot = async () => {
    deps.assertGrant();
    deps.signal.throwIfAborted();
    return resolveRegisteredReadRoot(deps, scope);
  };
  try {
    const root = await resolveRoot();
    const chain = await pathChain(root, parts);
    // The registry ID alone is not enough if its backing folder was reassigned.
    const physicalRoot = parts.reduce((path) => dirname(path), chain.path);
    if (readPin(root, physicalRoot, chain.identity[0]!) !== deps.assertGrant())
      throw Error("The workspace folder changed; a new owner read grant is required.");
    async function assertStable() {
      if ((await resolveRoot()) !== root) throw Error("The delegated workspace changed.");
      const fresh = await pathChain(root, parts);
      if (
        fresh.path !== chain.path ||
        fresh.identity.some((info, index) => !same(info, chain.identity[index]!))
      )
        throw Error("The selected project path changed.");
      deps.assertGrant();
      deps.signal.throwIfAborted();
    }
    let result: Result;
    if (query.kind === "read") {
      result = textPage(
        await readText(chain.path, chain.info, assertStable, query, deps.signal),
        relativePath,
        query.startLine,
      );
    } else {
      if (!chain.info.isDirectory()) throw Error("Select a project directory to list.");
      const sorted = await listEntryNames(chain.path, deps.signal, deps.managed);
      await assertStable();
      const entries: Array<{ name: string; kind: "directory" | "file" }> = [];
      let offset = query.offset;
      let remaining: number = maxReplyBytes;
      for (; offset < sorted.length && entries.length < maxPageNames; offset++) {
        const name = sorted[offset]!;
        const cost = Buffer.byteLength(JSON.stringify(name)) + 40;
        if (cost > remaining) break;
        // Confirm each name exists in the checked directory. The directory iterator
        // itself cannot prove the identity of a path that was replaced while opening.
        const info = await lstat(join(chain.path, name)).catch(() => null);
        if (
          !info ||
          info.dev !== chain.info.dev ||
          (!info.isDirectory() && !(info.isFile() && info.nlink === 1))
        )
          continue;
        entries.push({ name, kind: info.isDirectory() ? "directory" : "file" });
        remaining -= cost;
      }
      result = {
        kind: "list",
        relativePath,
        entries,
        nextOffset: offset < sorted.length ? offset : null,
      };
    }
    await assertStable();
    return result;
  } catch (error) {
    sanitizeFsError(error);
  }
}

async function listEntryNames(directory: string, signal: AbortSignal, managed?: boolean) {
  const names = new Set<string>();
  let visited = 0;
  for await (const item of await opendir(directory)) {
    signal.throwIfAborted();
    if (++visited > maxDirectoryEntries) throw Error("Directory is too large; select a subfolder.");
    if (workspaceEntryAllowed(item.name, managed) && (item.isDirectory() || item.isFile()))
      names.add(item.name);
  }
  return Array.from(names).sort();
}
