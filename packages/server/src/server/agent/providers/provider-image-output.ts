import { constants, type Stats } from "node:fs";
import { fileURLToPath } from "node:url";
import { inspectTaskArtifacts, prepareTaskArtifactDirectory, type TaskArtifactOwner } from "@getpaseo/plugin/server";
import type { AgentImageStore } from "../agent-sdk-types.js";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import path from "node:path";
import { parseLocalImagePath } from "@getpaseo/protocol/path-utils";

import { resolvePaseoHome } from "../../paseo-home.js";
import type { AgentTimelineItem } from "../agent-sdk-types.js";

export interface ProviderImageOutput {
  path?: string | null;
  url?: string | null;
  data?: string | null;
  mimeType?: string | null;
  altText?: string | null;
}

export interface MaterializedProviderImage {
  path: string;
}

const PROVIDER_IMAGE_ATTACHMENT_DIR = "paseo-attachments";
const PRIVATE_ATTACHMENT_DIR_MODE = 0o700;
const MATERIALIZED_IMAGE_FILE_MODE = 0o600;

let attachmentDirectory: Promise<string> | undefined;
const pendingWrites = new Map<string, Promise<MaterializedProviderImage>>();

function getMaterializedImageAttachmentDir(): Promise<string> {
  attachmentDirectory ??= createAttachmentDirectory().catch((error) => {
    attachmentDirectory = undefined;
    throw error;
  });
  return attachmentDirectory;
}

async function createAttachmentDirectory(): Promise<string> {
  const dir = path.join(resolvePaseoHome(), PROVIDER_IMAGE_ATTACHMENT_DIR);
  await fs.mkdir(dir, { recursive: true, mode: PRIVATE_ATTACHMENT_DIR_MODE });
  return dir;
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function getImageExtension(mimeType: string): string {
  switch (mimeType) {
    case "image/jpeg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/bmp":
      return "bmp";
    case "image/tiff":
      return "tiff";
    default:
      return "bin";
  }
}

// 128 MiB admits the measured 64 MiB fixture with headroom while bounding disk
// and decoding per image. This is materialization admission, not a wire schema limit.
export const MAX_PROVIDER_IMAGE_BYTES = 128 * 1024 * 1024;
const BASE64_CHUNK_CHARACTERS = 1024 * 1024; // Multiple of four; decode units stay aligned.
const DECODE_SLICE_MS = 10;
let decodeBudgetMs = DECODE_SLICE_MS;
let pendingDecodeYield: Promise<void> | undefined;

async function refillDecodeBudget(): Promise<void> {
  await setImmediate();
  decodeBudgetMs = DECODE_SLICE_MS;
  pendingDecodeYield = undefined;
}

function assertPrivateOwner(stats: Stats, mode: number): void {
  if (
    (process.getuid && stats.uid !== process.getuid()) ||
    (process.platform !== "win32" && (stats.mode & 0o777) !== mode)
  ) {
    throw new Error("Unsafe provider attachment ownership or permissions");
  }
}

function assertImageSignature(bytes: Buffer, extension: string): void {
  let valid = false;
  switch (extension) {
    case "png":
      valid = bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
      break;
    case "jpg":
      valid = bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
      break;
    case "webp":
      valid = bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
      break;
    case "gif":
      valid = /^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6));
      break;
    case "bmp":
      valid = bytes.toString("ascii", 0, 2) === "BM";
      break;
    case "tiff":
      valid = ["49492a00", "4d4d002a"].includes(bytes.subarray(0, 4).toString("hex"));
      break;
  }
  if (!valid) throw new Error("Invalid provider image signature");
}

async function validateAttachment(filePath: string): Promise<void> {
  const dir = path.dirname(filePath);
  const parent = await fs.lstat(dir);
  assertPrivateOwner(parent, PRIVATE_ATTACHMENT_DIR_MODE);
  if (!parent.isDirectory() || (await fs.realpath(dir)) !== dir)
    throw new Error("Unsafe attachment parent");
  const file = await fs.open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await file.stat();
    assertPrivateOwner(before, MATERIALIZED_IMAGE_FILE_MODE);
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.size === 0 ||
      before.size > MAX_PROVIDER_IMAGE_BYTES
    ) {
      throw new Error("Unsafe provider image file");
    }
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(256 * 1024);
    let position = 0;
    while (position < before.size) {
      const { bytesRead } = await file.read(
        buffer,
        0,
        Math.min(buffer.length, before.size - position),
        position,
      );
      if (!bytesRead) throw new Error("Provider image changed during read");
      if (position === 0)
        assertImageSignature(buffer.subarray(0, bytesRead), path.extname(filePath).slice(1));
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
      await setImmediate();
    }
    const after = await file.stat();
    const named = await fs.lstat(filePath);
    const parentAfter = await fs.lstat(dir);
    if (
      parent.dev !== parentAfter.dev ||
      parent.ino !== parentAfter.ino ||
      before.dev !== named.dev ||
      before.ino !== named.ino ||
      named.nlink !== 1 ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      path.basename(filePath).split(".")[0] !== hash.digest("hex")
    ) {
      throw new Error("Provider image identity or content changed");
    }
  } finally {
    await file.close();
  }
}

async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await fs.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const roomDirectories = new Map<string, Promise<string>>();

export function createProviderImageStore(owner: TaskArtifactOwner): AgentImageStore {
  const scope = { cwd: owner.cwd, workspaceId: owner.workspaceId };
  const key = JSON.stringify([scope.cwd, scope.workspaceId]);
  async function createDirectory() {
    const pending = roomDirectories.get(key);
    if (pending) return pending;
    const task = (async () => {
      const room = await prepareTaskArtifactDirectory(scope);
      const dir = path.join(room, PROVIDER_IMAGE_ATTACHMENT_DIR);
      await fs.mkdir(dir, { mode: PRIVATE_ATTACHMENT_DIR_MODE }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      const info = await fs.lstat(dir);
      assertPrivateOwner(info, PRIVATE_ATTACHMENT_DIR_MODE);
      if (!info.isDirectory() || (await fs.realpath(dir)) !== dir)
        throw new Error("Unsafe room image directory");
      return dir;
    })().finally(() => roomDirectories.delete(key));
    roomDirectories.set(key, task);
    return task;
  }
  return {
    materialize: (image) => materializeImageWithDirectory(image, createDirectory),
    resolvePath: async (source) => {
      if (!/(?:^|[/\\])\.paseo-task-artifacts(?:[/\\]|$)/i.test(source)) return source;
      try {
        const local = source.startsWith("file:") ? fileURLToPath(source) : source;
        const room = await inspectTaskArtifacts(scope);
        if (!room || path.dirname(local) !== path.join(room, PROVIDER_IMAGE_ATTACHMENT_DIR) ||
            !/^[0-9a-f]{64}\.(png|jpg|gif|webp|bmp|tiff)$/.test(path.basename(local))) return null;
        await validateAttachment(local);
        return local;
      } catch {
        // An unavailable scoped image must not become a reference to another workspace.
        return null;
      }
    },
  };
}

export function materializeProviderImage(image: { data: string; mimeType: string | null }): Promise<MaterializedProviderImage> {
  return materializeImageWithDirectory(image);
}

async function materializeImageWithDirectory(
  image: { data: string; mimeType: string | null },
  ownedDirectory?: () => Promise<string>,
): Promise<MaterializedProviderImage> {
  const maxEncodedCharacters = Math.ceil(MAX_PROVIDER_IMAGE_BYTES / 3) * 4;
  // Check length before inspecting/copying the payload, including a bounded data URI header.
  if (image.data.length > maxEncodedCharacters + 256) {
    throw new Error(`Image attachment exceeds ${MAX_PROVIDER_IMAGE_BYTES} bytes`);
  }
  let data = image.data;
  let mimeType = image.mimeType ?? "image/png";
  if (data.startsWith("data:")) {
    const separator = data.indexOf(";base64,");
    if (separator >= 0 && separator < 256) {
      mimeType = data.slice(5, separator);
      data = data.slice(separator + 8);
    }
  }
  if (data.length > maxEncodedCharacters) {
    throw new Error(`Image attachment exceeds ${MAX_PROVIDER_IMAGE_BYTES} bytes`);
  }
  const hash = createHash("sha256");
  const extension = getImageExtension(mimeType);
  let headerChecked = false;
  for await (const bytes of decodeImage(data)) {
    if (ownedDirectory && !headerChecked && bytes.length > 0) {
      assertImageSignature(bytes, extension);
      headerChecked = true;
    }
    hash.update(bytes);
  }
  if (ownedDirectory && !headerChecked) throw new Error("Empty room image");
  const filename = `${hash.digest("hex")}.${getImageExtension(mimeType)}`;
  if (ownedDirectory) {
    const dir = await ownedDirectory();
    const written = await materializeInDirectory(dir, filename, data, true);
    await validateAttachment(written.path);
    return written;
  }
  const directory = getMaterializedImageAttachmentDir();
  const dir = await directory;
  try {
    return await materializeInDirectory(dir, filename, data);
  } catch (error) {
    if (!isMissingPath(error)) throw error;
    // Other requests may have already replaced the directory after the same deletion.
    if (attachmentDirectory === directory) attachmentDirectory = undefined;
    const replacement = await getMaterializedImageAttachmentDir();
    return materializeInDirectory(replacement, filename, data);
  }
}

function materializeInDirectory(
  dir: string,
  filename: string,
  data: string,
  durable = false,
): Promise<MaterializedProviderImage> {
  const filePath = path.join(dir, filename);
  const pending = pendingWrites.get(filePath);
  if (pending) return pending;

  const write = publishImage(dir, filePath, data, durable).finally(() => {
    pendingWrites.delete(filePath);
  });
  pendingWrites.set(filePath, write);
  return write;
}

async function publishImage(
  dir: string,
  filePath: string,
  data: string,
  durable: boolean,
): Promise<MaterializedProviderImage> {
  const [directory, existing] = await Promise.allSettled([fs.lstat(dir), fs.stat(filePath)]);
  if (directory.status === "rejected") throw directory.reason;
  const stats = directory.value;
  const uid = process.platform === "win32" ? undefined : process.getuid?.();
  if (
    !stats.isDirectory() ||
    (uid !== undefined && (stats.uid !== uid || (stats.mode & 0o077) !== 0))
  ) {
    throw Object.assign(new Error("Private image attachment directory is unavailable"), {
      code: "ENOENT",
    });
  }
  if (existing.status === "fulfilled") return { path: filePath };
  if (!isMissingPath(existing.reason)) throw existing.reason;

  const stagingPath = path.join(dir, `.pending-${randomUUID()}`);
  const file = await fs.open(stagingPath, "wx", MATERIALIZED_IMAGE_FILE_MODE);
  try {
    try {
      // Restore owner permissions if the umask masked them at open.
      await file.chmod(MATERIALIZED_IMAGE_FILE_MODE);
      // Decode again only for new content, retaining one chunk at a time.
      for await (const bytes of decodeImage(data)) await file.writeFile(bytes);
      if (durable) await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(stagingPath, filePath);
    if (durable) await syncDirectory(dir);
    return { path: filePath };
  } catch (error) {
    await fs.unlink(stagingPath).catch((cleanupError) => {
      if (!isMissingPath(cleanupError)) throw cleanupError;
    });
    throw error;
  }
}

async function* decodeImage(data: string): AsyncGenerator<Buffer> {
  let carry = "";
  let decodedBytes = 0;
  for (let offset = 0; offset < data.length; offset += BASE64_CHUNK_CHARACTERS) {
    let pause = pendingDecodeYield;
    while (pause) {
      await pause;
      pause = pendingDecodeYield;
    }
    // Charge synchronous work across decoders. File I/O and idle time leave the budget intact.
    const startedAt = performance.now();
    // Buffer.from ignores non-base64 characters. Carry incomplete quartets so
    // line-wrapped payloads decode identically across chunk boundaries.
    const chunk =
      carry +
      data.slice(offset, offset + BASE64_CHUNK_CHARACTERS).replace(/[^A-Za-z0-9+/_=-]/g, "");
    const finalChunk = offset + BASE64_CHUNK_CHARACTERS >= data.length || chunk.includes("=");
    const end = finalChunk ? chunk.length : chunk.length - (chunk.length % 4);
    const bytes = Buffer.from(chunk.slice(0, end), "base64");
    decodeBudgetMs -= performance.now() - startedAt;
    if (decodeBudgetMs <= 0) pendingDecodeYield = refillDecodeBudget();
    carry = chunk.slice(end);
    decodedBytes += bytes.length;
    if (decodedBytes > MAX_PROVIDER_IMAGE_BYTES)
      throw new Error("Image attachment exceeds size limit");
    yield bytes;
    if (finalChunk) break;
  }
}

// Recognizes markdown rendered for a materialized provider image: its source is a content-hashed
// file in the attachments dir. Matching the full <hash>.<ext> shape (not just a leading "![")
// keeps user-authored text from being mistaken for a provider image during history replay. The
// separator still accepts old doubled-backslash Windows history; new Windows output uses file URIs.
const PROVIDER_IMAGE_MARKDOWN = new RegExp(
  `^!\\[[^\\]]*\\]\\([^)]*${PROVIDER_IMAGE_ATTACHMENT_DIR}(?:-[^/\\\\)]+)?[/\\\\]+(?:[^/\\\\)]+[/\\\\]+)?[0-9a-f]{64}\\.[a-z0-9]+\\)`,
);

export function isProviderImageMarkdown(text: string): boolean {
  return PROVIDER_IMAGE_MARKDOWN.test(text.trimStart());
}

interface RenderProviderImageOutputOptions {
  resolvePath?: (source: string) => Promise<string | null>;
  materialize?: (image: {
    data: string;
    mimeType: string | null;
  }) => Promise<MaterializedProviderImage>;
  toolCallId?: string | null;
  imageIndex?: number;
  messageId?: string | null;
}

export function createProviderImageMessageId(
  toolCallId: string | null | undefined,
  imageIndex = 0,
): string | undefined {
  const normalized = nonEmptyString(toolCallId);
  if (!normalized) {
    return undefined;
  }
  return `tool-image:${normalized}:${imageIndex}`;
}

function nonEmptyString(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function isDataImageSource(source: string): boolean {
  return source.trim().toLowerCase().startsWith("data:image/");
}

function escapeMarkdownImageAlt(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
}

function encodeFilePath(value: string): string {
  return value
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

const OMITTED_PROVIDER_IMAGE_MESSAGE =
  "Image output was omitted because it was not available as a file path or URL.";

function markdownImageSource(value: string): string | null {
  if (/^(https?:|blob:)/i.test(value)) {
    return value;
  }

  const parsed = parseLocalImagePath(value);
  if (!parsed) {
    return null;
  }

  switch (parsed.kind) {
    case "drive": {
      const drive = parsed.path.slice(0, 2);
      return `file:///${drive}${encodeFilePath(parsed.path.slice(2))}`;
    }
    case "unc": {
      const suffix = parsed.segments.length
        ? `/${parsed.segments.map((segment) => encodeURIComponent(segment)).join("/")}`
        : "";
      return `file://${encodeURIComponent(parsed.host)}/${encodeURIComponent(parsed.share)}${suffix}`;
    }
    case "posix":
      return `file://${encodeFilePath(parsed.path)}`;
    case "relative":
      return parsed.path;
  }
}

function escapeMarkdownImageSource(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\)/g, "\\)");
}

export async function renderProviderImageOutputAsAssistantMarkdown(
  image: ProviderImageOutput,
  options: RenderProviderImageOutputOptions = {},
): Promise<AgentTimelineItem | null> {
  const messageId =
    nonEmptyString(options.messageId) ??
    createProviderImageMessageId(options.toolCallId, options.imageIndex);
  const assistantMessage = (text: string): AgentTimelineItem => ({
    type: "assistant_message",
    text,
    ...(messageId ? { messageId } : {}),
  });
  const source = nonEmptyString(image.path) ?? nonEmptyString(image.url);
  if (source && !isDataImageSource(source)) {
    const local = options.resolvePath ? await options.resolvePath(source) : source;
    const resolvedSource = local ? markdownImageSource(local) : null;
    if (resolvedSource) {
      const altText = escapeMarkdownImageAlt(nonEmptyString(image.altText) ?? "Image");
      // Image outputs remain standalone paragraphs when adjacent assistant chunks merge.
      return assistantMessage(
        `\n\n![${altText}](${escapeMarkdownImageSource(resolvedSource)})\n\n`,
      );
    }
  }

  const data = nonEmptyString(image.data) ?? (source && isDataImageSource(source) ? source : null);
  if (!data) {
    return source ? assistantMessage(OMITTED_PROVIDER_IMAGE_MESSAGE) : null;
  }

  let materialized: MaterializedProviderImage | null = null;
  try {
    materialized = options.materialize
      ? await options.materialize({
          data,
          mimeType: nonEmptyString(image.mimeType),
        })
      : null;
  } catch {
    materialized = null;
  }
  const materializedSource = materialized?.path ? markdownImageSource(materialized.path) : null;
  if (!materializedSource || isDataImageSource(materialized!.path)) {
    return assistantMessage(OMITTED_PROVIDER_IMAGE_MESSAGE);
  }

  const altText = escapeMarkdownImageAlt(nonEmptyString(image.altText) ?? "Image");
  return assistantMessage(
    `\n\n![${altText}](${escapeMarkdownImageSource(materializedSource)})\n\n`,
  );
}
