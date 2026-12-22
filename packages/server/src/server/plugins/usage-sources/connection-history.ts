import { readFile } from "node:fs/promises";
import { z } from "zod";
import { writeJsonFileAtomic } from "../../atomic-file.js";

export interface UsageConnectionStore {
  has(sourceId: string): Promise<boolean>;
  remember(sourceId: string): Promise<void>;
}

const sourceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const historySchema = z.object({ version: z.literal(1), sources: z.array(sourceId) }).strict();

/** Only source IDs survive restart: no account identity, credential locator or token. */
export class UsageConnectionHistory implements UsageConnectionStore {
  private loaded?: Promise<Set<string>>;
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly legacyConnected?: (sourceId: string) => Promise<boolean>,
  ) {}

  private read(): Promise<Set<string>> {
    return (this.loaded ??= (async () => {
      try {
        return new Set(historySchema.parse(JSON.parse(await readFile(this.file, "utf8"))).sources);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set<string>();
        // Never replace an unreadable/corrupt history with an empty snapshot.
        throw error;
      }
    })().catch((error) => {
      // Preserve the unreadable file but allow a later read after repair.
      this.loaded = undefined;
      throw error;
    }));
  }

  async has(id: string): Promise<boolean> {
    if ((await this.read()).has(id)) return true;
    if (!(await this.legacyConnected?.(id))) return false;
    await this.remember(id);
    return true;
  }

  remember(id: string): Promise<void> {
    sourceId.parse(id);
    const write = this.writes
      .catch(() => {})
      .then(async () => {
        const known = await this.read();
        if (known.has(id)) return undefined;
        await writeJsonFileAtomic(this.file, { version: 1, sources: [...known, id].sort() });
        known.add(id);
        return undefined;
      });
    this.writes = write;
    return write;
  }
}

/** Legacy Claude metadata is evidence of a past OAuth connection, never current
 * credentials or account identity. Only the boolean leaves this function. */
export async function hasLegacyClaudeConnection(metadataFile: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(metadataFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const metadata = z
    .object({
      oauthAccount: z
        .object({ accountUuid: z.string().min(1) })
        .nullable()
        .optional(),
    })
    .parse(JSON.parse(raw));
  return metadata.oauthAccount != null;
}
