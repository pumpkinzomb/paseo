import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writePrivateFileAtomic } from "../private-files.js";

export const PassiveLeadNoteSchema = z.strictObject({
  noteId: z.uuid(),
  sourceServerId: z.string().min(1).max(180),
  sourceAgentId: z.uuid(),
  text: z.string().trim().min(1).max(2000),
});
export type PassiveLeadNote = z.infer<typeof PassiveLeadNoteSchema>;
const rowSchema = PassiveLeadNoteSchema.extend({ receivedAt: z.iso.datetime() });
const maxNotes = 40;
const dataSchema = z.array(rowSchema).max(maxNotes);
const queues = new Map<string, Promise<unknown>>();

function inboxPath(home: string, recipientId: string) {
  return join(home, "passive-lead-notes-v1", z.uuid().parse(recipientId) + ".json");
}
async function readNotes(file: string) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 600_000) throw Error("Lead note inbox is unavailable");
    return dataSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function depositPassiveLeadNote(input: {
  home: string;
  recipientId: string;
  note: PassiveLeadNote;
  assertAllowed(): void | Promise<void>;
}) {
  const file = inboxPath(input.home, input.recipientId);
  const note = PassiveLeadNoteSchema.parse(input.note);
  const next = (queues.get(file) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      await input.assertAllowed();
      const rows = await readNotes(file);
      const existing = rows.find(
        (r) =>
          r.sourceServerId === note.sourceServerId &&
          r.sourceAgentId === note.sourceAgentId &&
          r.noteId === note.noteId,
      );
      if (existing) {
        if (existing.text !== note.text)
          throw Error("Lead note ID already used for different text");
        return { receivedAt: existing.receivedAt };
      }
      const row = { ...note, receivedAt: new Date().toISOString() };
      await input.assertAllowed();
      await writePrivateFileAtomic(file, JSON.stringify([row, ...rows].slice(0, maxNotes)));
      return { receivedAt: row.receivedAt };
    });
  queues.set(file, next);
  try {
    return await next;
  } finally {
    if (queues.get(file) === next) queues.delete(file);
  }
}

export function listPassiveLeadNotes(home: string, recipientId: string) {
  return readNotes(inboxPath(home, recipientId));
}
