import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  mkdir,
  lstat,
  realpath,
  open,
  rename,
  link,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import {
  STUDIO_FILE_MAX_BYTES,
  StudioDocumentSchema,
  StudioEditSchema,
  type StudioContent,
  type StudioDocument,
  type StudioEdit,
} from "@getpaseo/plugin";
import { exportStudioOffice } from "./studio-office-export.js";

const DIRECTORY = "Office Studio";
const OFFICE_EXTENSIONS = {
  workbook: "xlsx",
  document: "docx",
  presentation: "pptx",
} as const;
const MAX_EXPORT_BYTES = 20 * 1024 * 1024;
const SOURCE_NAME =
  /^[a-z0-9][a-z0-9-]{0,47}-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.paseostudio$/;

type StudioDirectory = {
  root: string;
  directory: string;
  rootStat: Stats;
  directoryStat: Stats;
};
type FileLocation = StudioDirectory & { absolute: string; relative: string };

function isError(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameSnapshot(left: Stats, right: Stats): boolean {
  return (
    sameFile(left, right) &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

async function directoryInfo(directory: string): Promise<Stats> {
  const info = await lstat(directory);
  if (!info.isDirectory() || (await realpath(directory)) !== directory) {
    throw new Error("Studio requires a canonical physical workspace directory");
  }
  return info;
}

async function prepareDirectory(
  workspace: string,
  create = false
): Promise<StudioDirectory> {
  if (!path.isAbsolute(workspace))
    throw new Error("Studio workspace must be an absolute path");
  const root = path.resolve(workspace);
  const rootStat = await directoryInfo(root);
  const directory = path.join(root, DIRECTORY);
  if (create) {
    await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
      if (!isError(error, "EEXIST")) throw error;
    });
  }
  const directoryStat = await directoryInfo(directory);
  const resolved = { root, directory, rootStat, directoryStat };
  await verifyDirectory(resolved);
  return resolved;
}

async function verifyDirectory(location: StudioDirectory): Promise<void> {
  if (
    !sameFile(location.rootStat, await directoryInfo(location.root)) ||
    !sameFile(location.directoryStat, await directoryInfo(location.directory))
  ) {
    throw new Error("Studio workspace changed during the operation");
  }
}

function locate(directory: StudioDirectory, file: string): FileLocation {
  const name = path.basename(file);
  const relative = path.join(DIRECTORY, name);
  const absolute = path.join(directory.root, relative);
  if (!SOURCE_NAME.test(name) || (file !== relative && file !== absolute)) {
    throw new Error("Invalid Studio document path");
  }
  return { ...directory, absolute, relative };
}

function checkRegular(stat: Stats, limit: number): void {
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) {
    throw new Error(
      "Studio file is not a regular private file within the size limit"
    );
  }
}

async function readBytes(
  location: StudioDirectory,
  file: string,
  max: number
): Promise<{ bytes: Buffer; stat: Stats }> {
  await verifyDirectory(location);
  const expected = await lstat(file);
  checkRegular(expected, max);
  // O_NONBLOCK keeps a replaced FIFO from hanging before we can fstat it.
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stat = await handle.stat();
    checkRegular(stat, max);
    if (!sameSnapshot(expected, stat))
      throw new Error("Studio file changed while being opened");

    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset
      );
      if (bytesRead === 0)
        throw new Error("Studio file changed while being read");
      offset += bytesRead;
    }
    if (
      !sameSnapshot(stat, await handle.stat()) ||
      !sameSnapshot(stat, await lstat(file))
    ) {
      throw new Error("Studio file changed while being read");
    }
    await verifyDirectory(location);
    return { bytes, stat };
  } finally {
    await handle.close();
  }
}

async function readSnapshot(
  location: FileLocation
): Promise<{ document: StudioDocument; stat: Stats }> {
  const { bytes, stat } = await readBytes(
    location,
    location.absolute,
    STUDIO_FILE_MAX_BYTES
  );
  const document = StudioDocumentSchema.parse(
    JSON.parse(bytes.toString("utf8"))
  );
  if (
    document.originalPath !== undefined &&
    originalLocation(
      location.root,
      document.originalPath,
      document.content.kind
    ).relative !== document.originalPath
  ) {
    throw new Error("Studio original must use a workspace-relative path");
  }
  return { document, stat };
}

function encode(document: StudioDocument): Buffer {
  const bytes = Buffer.from(
    JSON.stringify(StudioDocumentSchema.parse(document)) + "\n"
  );
  if (bytes.length > STUDIO_FILE_MAX_BYTES)
    throw new Error("Studio document exceeds the file size limit");
  return bytes;
}

async function atomicWrite(
  location: StudioDirectory,
  file: string,
  bytes: Buffer,
  expected?: Stats
): Promise<void> {
  const temporary = path.join(location.directory, `.pending-${randomUUID()}`);
  let identity: Stats | undefined;
  await verifyDirectory(location);
  try {
    const handle = await open(
      temporary,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600
    );
    try {
      identity = await handle.stat();
      await verifyDirectory(location);
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await verifyDirectory(location);
    const currentTemporary = await lstat(temporary);
    if (!sameFile(identity, currentTemporary) || currentTemporary.nlink !== 1) {
      throw new Error("Studio staging file was replaced");
    }
    if (expected) {
      const old = await lstat(file);
      if (!sameSnapshot(expected, old))
        throw new Error("Studio document changed before save");
      await rename(temporary, file);
      identity = undefined;
    } else {
      // Unlike rename, link never replaces a destination (even a symlink).
      await link(temporary, file);
    }
  } finally {
    if (identity) {
      await verifyDirectory(location);
      const current = await lstat(temporary).catch((error: unknown) => {
        if (!isError(error, "ENOENT")) throw error;
        return undefined;
      });
      if (current && sameFile(identity, current)) await unlink(temporary);
    }
  }
}

const pending = new Map<string, Promise<void>>();

async function serialized<T>(
  key: string,
  callback: () => Promise<T>
): Promise<T> {
  const previous = pending.get(key) ?? Promise.resolve();
  const result = previous.then(callback);
  const tail = result.then(
    () => {},
    () => {}
  );
  pending.set(key, tail);
  try {
    return await result;
  } finally {
    if (pending.get(key) === tail) pending.delete(key);
  }
}

function initialContent(kind: StudioContent["kind"]): StudioContent {
  switch (kind) {
    case "workbook":
      return { kind, sheets: [{ name: "Sheet1", cells: {} }] };
    case "document":
      return { kind, paragraphs: [""] };
    case "presentation":
      return { kind, slides: [{ title: "", body: "" }] };
  }
}

function originalLocation(
  root: string,
  originalPath: string,
  kind: StudioContent["kind"]
) {
  if (originalPath.includes("\0"))
    throw new Error("Invalid Studio original path");
  const absolute = path.resolve(root, originalPath);
  const relative = path.relative(root, absolute);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    (originalPath !== relative && originalPath !== absolute) ||
    path.extname(absolute).toLowerCase() !== "." + OFFICE_EXTENSIONS[kind]
  ) {
    throw new Error(
      "Studio original must be a matching Office file inside this workspace"
    );
  }
  return { absolute, relative };
}

async function resolveOriginal(
  location: StudioDirectory,
  originalPath: string,
  kind: StudioContent["kind"]
): Promise<string> {
  await verifyDirectory(location);
  const { absolute, relative } = originalLocation(
    location.root,
    originalPath,
    kind
  );
  const stat = await lstat(absolute);
  if (
    (await realpath(absolute)) !== absolute ||
    !stat.isFile() ||
    stat.nlink !== 1 ||
    !sameSnapshot(stat, await lstat(absolute))
  ) {
    throw new Error("Studio original must be a canonical physical Office file");
  }
  await verifyDirectory(location);
  return relative;
}

export async function createStudioDocument(
  root: string,
  title: string,
  kind: StudioContent["kind"],
  originalPath?: string
): Promise<{ path: string; document: StudioDocument }> {
  const directory = await prepareDirectory(root, true);
  const original =
    originalPath === undefined
      ? undefined
      : await resolveOriginal(directory, originalPath, kind);
  const document = StudioDocumentSchema.parse({
    version: 1,
    revision: 0,
    title,
    content: initialContent(kind),
    ...(original !== undefined ? { originalPath: original } : {}),
  });
  const bytes = encode(document);
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "studio";
  const location = locate(
    directory,
    path.join(DIRECTORY, `${slug}-${randomUUID()}.paseostudio`)
  );
  await atomicWrite(location, location.absolute, bytes);
  return { path: location.relative, document };
}

export async function readStudioDocument(
  root: string,
  file: string
): Promise<StudioDocument> {
  const location = locate(await prepareDirectory(root), file);
  return serialized(
    location.absolute,
    async () => (await readSnapshot(location)).document
  );
}

function assertIndex(index: number, length: number): void {
  if (!Number.isSafeInteger(index) || index < 0 || index >= length) {
    throw new Error("Studio edit index is out of range");
  }
}

function updateContent(
  content: StudioContent,
  edit: StudioEdit
): StudioContent {
  switch (edit.type) {
    case "cells":
      if (content.kind !== "workbook") break;
      assertIndex(edit.sheet, content.sheets.length);
      return {
        ...content,
        sheets: content.sheets.map((sheet, index) => {
          if (index !== edit.sheet) return sheet;
          const cells = { ...sheet.cells };
          for (const [address, value] of Object.entries(edit.cells)) {
            if (value === "") delete cells[address];
            else cells[address] = value;
          }
          return { ...sheet, cells };
        }),
      };
    case "addSheet":
      if (content.kind !== "workbook") break;
      if (
        content.sheets.some(
          (sheet) => sheet.name.toLowerCase() === edit.name.toLowerCase()
        )
      ) {
        throw new Error("A Studio sheet with that name already exists");
      }
      return {
        ...content,
        sheets: [...content.sheets, { name: edit.name, cells: {} }],
      };
    case "paragraph":
      if (content.kind !== "document") break;
      assertIndex(edit.index, content.paragraphs.length);
      return {
        ...content,
        paragraphs: content.paragraphs.map((line, index) =>
          index === edit.index ? edit.text : line
        ),
      };
    case "addParagraph":
      if (content.kind !== "document") break;
      return { ...content, paragraphs: [...content.paragraphs, edit.text] };
    case "slide":
      if (content.kind !== "presentation") break;
      assertIndex(edit.index, content.slides.length);
      return {
        ...content,
        slides: content.slides.map((slide, index) =>
          index === edit.index ? { title: edit.title, body: edit.body } : slide
        ),
      };
    case "addSlide":
      if (content.kind !== "presentation") break;
      return {
        ...content,
        slides: [...content.slides, { title: edit.title, body: edit.body }],
      };
  }
  throw new Error("Studio edit does not match document format");
}

function requireRevision(document: StudioDocument, revision: number): void {
  if (document.revision !== revision) {
    throw new Error(
      `Studio revision conflict: expected ${revision}, current ${document.revision}. Reload before retrying.`
    );
  }
}

export async function applyStudioEdit(
  root: string,
  file: string,
  revision: number,
  edit: StudioEdit,
  actor: "user" | "agent"
): Promise<StudioDocument> {
  const location = locate(await prepareDirectory(root), file);
  return serialized(location.absolute, async () => {
    const { document, stat } = await readSnapshot(location);
    requireRevision(document, revision);
    const parsedEdit = StudioEditSchema.parse(edit);
    const next = StudioDocumentSchema.parse({
      ...document,
      revision: revision + 1,
      content: updateContent(document.content, parsedEdit),
      lastEdit: { actor, edit: parsedEdit },
    });
    await atomicWrite(location, location.absolute, encode(next), stat);
    return next;
  });
}

export async function exportStudioDocument(
  root: string,
  file: string,
  revision: number
): Promise<{ path: string }> {
  const location = locate(await prepareDirectory(root), file);
  return serialized(location.absolute, async () => {
    const { document } = await readSnapshot(location);
    requireRevision(document, revision);
    const bytes = await exportStudioOffice(document.content);
    if (bytes.length > MAX_EXPORT_BYTES)
      throw new Error("Studio export exceeds the file size limit");
    const extension = OFFICE_EXTENSIONS[document.content.kind];
    const relative = location.relative.replace(
      /\.paseostudio$/,
      `-r${revision}.${extension}`
    );
    const absolute = path.join(location.root, relative);
    try {
      await atomicWrite(location, absolute, bytes);
    } catch (error) {
      if (!isError(error, "EEXIST")) throw error;
      const existing = await readBytes(location, absolute, MAX_EXPORT_BYTES);
      if (!existing.bytes.equals(bytes))
        throw new Error("Studio export destination already exists");
    }
    return { path: relative };
  });
}
