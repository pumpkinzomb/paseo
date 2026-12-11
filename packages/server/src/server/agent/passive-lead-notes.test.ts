import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { depositPassiveLeadNote, listPassiveLeadNotes } from "./passive-lead-notes.js";

test("stores separately by exact recipient, serializes, and refuses spoofed paths and stale authority", async () => {
  const home = await mkdtemp(join(tmpdir(), "lead-note-"));
  const recipientId = "11111111-1111-4111-8111-111111111111";
  const other = "22222222-2222-4222-8222-222222222222";
  const note = {
    noteId: "33333333-3333-4333-8333-333333333333",
    sourceServerId: "book",
    sourceAgentId: other,
    text: "For your information.",
  };
  const input = { home, recipientId, note, assertAllowed: () => {} };
  try {
    const [a, b] = await Promise.all([
      depositPassiveLeadNote(input),
      depositPassiveLeadNote(input),
    ]);
    expect(a).toEqual(b);
    await expect(listPassiveLeadNotes(home, recipientId)).resolves.toMatchObject([{ ...note }]);
    await expect(listPassiveLeadNotes(home, other)).resolves.toEqual([]);
    await expect(
      depositPassiveLeadNote({ ...input, recipientId: "../unrelated" }),
    ).rejects.toThrow();
    await expect(
      depositPassiveLeadNote({ ...input, note: { ...note, text: "Altered" } }),
    ).rejects.toThrow("different text");
    await expect(
      depositPassiveLeadNote({
        ...input,
        assertAllowed() {
          throw Error("no trust");
        },
      }),
    ).rejects.toThrow("no trust");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
