import type { FileHandle } from "node:fs/promises";
import { z } from "zod";

export async function physicalAsarMetadataBytes(handle: FileHandle, archiveSize: number) {
  const read = async (size: number, position: number) => {
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, offset, size - offset, position + offset);
      if (!bytesRead) throw Error("Truncated physical ASAR");
      offset += bytesRead;
    }
    return buffer;
  };
  const prefix = await read(8, 0),
    headerSize = prefix.readUInt32LE(4);
  if (
    prefix.readUInt32LE(0) !== 4 ||
    headerSize < 8 ||
    headerSize > 16 * 1024 * 1024 ||
    headerSize + 8 > archiveSize
  )
    throw Error("Invalid ASAR header size");
  const header = await read(headerSize, 8),
    jsonSize = header.readUInt32LE(4);
  if (
    header.readUInt32LE(0) !== headerSize - 4 ||
    jsonSize < 2 ||
    jsonSize > headerSize - 8 ||
    headerSize - 8 - jsonSize > 3
  )
    throw Error("Invalid ASAR header JSON");
  const entry = z
    .object({
      files: z.object({
        "package.json": z
          .object({
            size: z
              .number()
              .int()
              .positive()
              .max(1024 * 1024),
            offset: z.string().regex(/^(0|[1-9][0-9]*)$/),
            integrity: z.unknown().optional(),
          })
          .strict(),
      }),
    })
    .parse(JSON.parse(header.subarray(8, 8 + jsonSize).toString("utf8"))).files["package.json"];
  const offset = Number(entry.offset),
    position = 8 + headerSize + offset;
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(position) ||
    !Number.isSafeInteger(position + entry.size) ||
    position + entry.size > archiveSize
  )
    throw Error("Invalid ASAR package bounds");
  return read(entry.size, position);
}
