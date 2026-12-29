import { lstat } from "node:fs/promises";

// A rollback build can replace an entire JSON file, including its timestamp.
// Only reuse the SQLite snapshot for the same path and filesystem revision.
export async function registryRevision(filePath: string): Promise<string | undefined> {
  try {
    const stat = await lstat(filePath, { bigint: true });
    if (!stat.isFile() || stat.ino === 0n) return;
    return JSON.stringify([
      filePath,
      String(stat.dev),
      String(stat.ino),
      String(stat.size),
      String(stat.ctimeNs),
      String(stat.mtimeNs),
    ]);
  } catch {
    return undefined;
  }
}
