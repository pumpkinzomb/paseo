import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { constants, type Stats } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import {
  prepareTaskArtifactDirectory,
  inspectTaskArtifacts,
  type TaskArtifactOwner,
} from "@getpaseo/plugin/server";
import type { AgentImageStore } from "../agent-sdk-types.js";
import path from "node:path";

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

// Bound decoding/publication across live turns and history. A rejected operation
// must not poison later requests. Room-owned stores survive checkout retirement.
let pendingMaterialization: Promise<unknown> = Promise.resolve();

function assertPrivateOwner(stats: Stats, mode: number): void {
  if (
    (process.getuid && stats.uid !== process.getuid()) ||
    (process.platform !== "win32" && (stats.mode & 0o777) !== mode)
  ) {
    throw new Error("Unsafe provider attachment ownership or permissions");
  }
}

let temporaryImageDirectory: string | null = null;
async function getTemporaryImageDirectory(): Promise<string> {
  if (temporaryImageDirectory) {
    try {
      await fs.lstat(temporaryImageDirectory);
      return temporaryImageDirectory;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  temporaryImageDirectory = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), `${PROVIDER_IMAGE_ATTACHMENT_DIR}-`)),
  );
  return temporaryImageDirectory;
}

async function privateImageDirectory(root: string, create: boolean): Promise<string> {
  const dir = path.join(root, PROVIDER_IMAGE_ATTACHMENT_DIR);
  if (create) {
    try {
      await fs.mkdir(dir, { mode: PRIVATE_ATTACHMENT_DIR_MODE });
      await syncDirectory(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const stats = await fs.lstat(dir);
  assertPrivateOwner(stats, PRIVATE_ATTACHMENT_DIR_MODE);
  if (!stats.isDirectory() || (await fs.realpath(dir)) !== dir)
    throw new Error("Unsafe provider attachment directory");
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && /^\.pending-[A-Za-z0-9_-]+$/.test(entry.name)) {
      const staging = path.join(dir, entry.name);
      const stagingStats = await fs.lstat(staging);
      assertPrivateOwner(stagingStats, PRIVATE_ATTACHMENT_DIR_MODE);
      if (!stagingStats.isDirectory() || (await fs.realpath(staging)) !== staging)
        throw new Error("Unsafe staged attachment directory");
      const pending = await fs.readdir(staging);
      if (pending.length > 1 || pending.some((name) => name !== "image"))
        throw new Error("Unknown staged attachment data");
      if (pending.length) {
        const file = await fs.lstat(path.join(staging, "image"));
        assertPrivateOwner(file, MATERIALIZED_IMAGE_FILE_MODE);
        if (!file.isFile() || file.nlink !== 1) throw new Error("Unsafe staged attachment");
      }
      continue;
    }
    if (!entry.isFile() || !/^[0-9a-f]{64}\.(?:png|jpg|webp|gif|bmp|tiff)$/.test(entry.name)) {
      throw new Error("Unknown provider attachment data");
    }
    const file = await fs.lstat(path.join(dir, entry.name));
    assertPrivateOwner(file, MATERIALIZED_IMAGE_FILE_MODE);
    if (!file.isFile() || file.nlink !== 1) throw new Error("Unsafe provider attachment");
  }
  return dir;
}

/** The manager supplies a backend-home owner from its trusted workspace registry. */
export function createProviderImageStore(owner: TaskArtifactOwner): AgentImageStore {
  const scope = { cwd: owner.cwd, workspaceId: owner.workspaceId };
  const directory = async (create: boolean): Promise<string> => {
    const root = create
      ? await prepareTaskArtifactDirectory(scope)
      : await inspectTaskArtifacts(scope);
    if (!root) throw Object.assign(new Error("No retained room images"), { code: "ENOENT" });
    return privateImageDirectory(root, create);
  };
  return {
    materialize: (image) => enqueueImage(image, () => directory(true)),
    resolvePath: (source) => retainedImageSource(source, () => directory(false)),
  };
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

async function retainedImageSource(
  source: string,
  directory: () => Promise<string>,
): Promise<string> {
  let local = source;
  try {
    if (source.startsWith("file:")) local = fileURLToPath(source);
  } catch {
    return source;
  }
  if (
    !path.isAbsolute(local) ||
    !/^paseo-attachments(?:-[A-Za-z0-9_-]+)?$/.test(path.basename(path.dirname(local))) ||
    !/^[0-9a-f]{64}\.(?:png|jpg|webp|gif|bmp|tiff)$/.test(path.basename(local))
  )
    return source;
  try {
    const dir = await directory();
    const retained = path.join(dir, path.basename(local));
    await validateAttachment(retained);
    return retained;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return source;
    throw error;
  }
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
const BASE64_CHUNK_CHARACTERS = 256 * 1024; // Multiple of four; decode units stay aligned.

export function materializeProviderImage(image: {
  data: string;
  mimeType: string | null;
}): Promise<MaterializedProviderImage> {
  // Unowned internal/direct callers retain disposable temporary storage. Persistent
  // room copies require the manager-created store; never infer ownership from cwd.
  return enqueueImage(image, getTemporaryImageDirectory);
}

function enqueueImage(
  image: { data: string; mimeType: string | null },
  directory: () => Promise<string>,
): Promise<MaterializedProviderImage> {
  const result = pendingMaterialization.then(() => materializeImage(image, directory));
  pendingMaterialization = result.catch(() => {});
  return result;
}

async function materializeImage(
  image: {
    data: string;
    mimeType: string | null;
  },
  directory: () => Promise<string>,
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
  let first = true;
  const extension = getImageExtension(mimeType);
  for await (const bytes of decodeImage(data)) {
    if (first) assertImageSignature(bytes, extension);
    first = false;
    hash.update(bytes);
  }
  if (first) throw new Error("Empty provider image");
  const dir = await directory();
  const filePath = path.join(dir, `${hash.digest("hex")}.${extension}`);
  try {
    await validateAttachment(filePath);
    await syncDirectory(dir);
    return { path: filePath };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const directoryIdentity = await fs.lstat(dir);
  const staging = await fs.mkdtemp(path.join(dir, ".pending-"));
  const stagingPath = path.join(staging, "image");
  try {
    await fs.chmod(staging, PRIVATE_ATTACHMENT_DIR_MODE);
    const file = await fs.open(stagingPath, "wx", MATERIALIZED_IMAGE_FILE_MODE);
    try {
      await file.chmod(MATERIALIZED_IMAGE_FILE_MODE);
      // Decode again only for a new hash. This bounds retained memory to one chunk
      // and performs no writes at all for repeated content, including history replay.
      for await (const bytes of decodeImage(data)) await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    const currentDirectory = await fs.lstat(await directory());
    if (
      currentDirectory.dev !== directoryIdentity.dev ||
      currentDirectory.ino !== directoryIdentity.ino
    )
      throw new Error("Attachment directory changed");
    try {
      await fs.link(stagingPath, filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await fs.unlink(stagingPath);
    await validateAttachment(filePath);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
    await syncDirectory(dir);
  }
  return { path: filePath };
}

async function* decodeImage(data: string): AsyncGenerator<Buffer> {
  let carry = "";
  let decodedBytes = 0;
  for (let offset = 0; offset < data.length; offset += BASE64_CHUNK_CHARACTERS) {
    // Buffer.from ignores non-base64 characters. Carry incomplete quartets so
    // line-wrapped payloads decode identically across chunk boundaries.
    const chunk =
      carry +
      data.slice(offset, offset + BASE64_CHUNK_CHARACTERS).replace(/[^A-Za-z0-9+/_=-]/g, "");
    const finalChunk = offset + BASE64_CHUNK_CHARACTERS >= data.length || chunk.includes("=");
    const end = finalChunk ? chunk.length : chunk.length - (chunk.length % 4);
    const bytes = Buffer.from(chunk.slice(0, end), "base64");
    carry = chunk.slice(end);
    decodedBytes += bytes.length;
    if (decodedBytes > MAX_PROVIDER_IMAGE_BYTES)
      throw new Error("Image attachment exceeds size limit");
    yield bytes;
    await setImmediate();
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
  resolvePath?: (source: string) => Promise<string>;
  materialize?: (image: {
    data: string;
    mimeType: string | null;
  }) => Promise<MaterializedProviderImage>;
}

export function providerImageOutputOptions(
  images?: AgentImageStore,
): RenderProviderImageOutputOptions {
  return images ?? { materialize: materializeProviderImage };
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

function windowsFileUri(value: string): string | null {
  const isWindowsNetworkPath = value.startsWith("\\\\");
  let normalizedPath = value.replace(/\\/g, "/");
  if (/^\/\/\?\/UNC\//i.test(normalizedPath)) {
    normalizedPath = `//${normalizedPath.slice(8)}`;
  } else if (/^\/\/\?\/[A-Za-z]:\//.test(normalizedPath)) {
    normalizedPath = normalizedPath.slice(4);
  }

  if (/^[A-Za-z]:\//.test(normalizedPath)) {
    const drive = normalizedPath.slice(0, 2);
    return `file:///${drive}${encodeFilePath(normalizedPath.slice(2))}`;
  }
  if (isWindowsNetworkPath && normalizedPath.startsWith("//")) {
    return `file:${encodeFilePath(normalizedPath)}`;
  }
  return null;
}

function markdownImageSource(value: string): string {
  const windowsUri = windowsFileUri(value);
  if (windowsUri) {
    return windowsUri;
  }
  if (value.startsWith("/")) {
    return `file://${encodeFilePath(value)}`;
  }
  return value;
}

function escapeMarkdownImageSource(value: string): string {
  return markdownImageSource(value).replace(/\\/g, "\\\\").replace(/\)/g, "\\)");
}

export async function renderProviderImageOutputAsAssistantMarkdown(
  image: ProviderImageOutput,
  options: RenderProviderImageOutputOptions = {},
): Promise<AgentTimelineItem | null> {
  const source = nonEmptyString(image.path) ?? nonEmptyString(image.url);
  if (source && !isDataImageSource(source)) {
    const altText = escapeMarkdownImageAlt(nonEmptyString(image.altText) ?? "Image");
    return {
      type: "assistant_message",
      // Image outputs remain standalone paragraphs when adjacent assistant chunks merge.
      text: `\n\n![${altText}](${escapeMarkdownImageSource(options.resolvePath ? await options.resolvePath(source) : source)})\n\n`,
    };
  }

  const data = nonEmptyString(image.data) ?? (source && isDataImageSource(source) ? source : null);
  if (!data) {
    return null;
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
  if (!materialized?.path || isDataImageSource(materialized.path)) {
    return {
      type: "assistant_message",
      text: "Image output was omitted because it was not available as a file path or URL.",
    };
  }

  const altText = escapeMarkdownImageAlt(nonEmptyString(image.altText) ?? "Image");
  return {
    type: "assistant_message",
    text: `\n\n![${altText}](${escapeMarkdownImageSource(materialized.path)})\n\n`,
  };
}
