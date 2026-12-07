import { afterEach, expect, it } from "vitest";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { assertReviewedStrandedFile, readReviewedStrandedFile } from "./stranded-review-file.js";
const cleanups: string[] = [];
afterEach(async () => {
  for (const dir of cleanups.splice(0)) await rm(dir, { recursive: true, force: true });
});

it("uses the exact resumed evidence during ownership claim without touching prior review", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "stranded-review-"));
  cleanups.push(dir);
  const old = path.join(dir, "approved-plan.json"), resumed = path.join(dir, "approved-resumed-review.json");
  await writeFile(old, "original", { mode: 0o600 });
  expect((await readReviewedStrandedFile(dir, true)).file).toBe(old);
  await writeFile(resumed, "resumed", { mode: 0o600 });
  await expect(readReviewedStrandedFile(dir, false)).rejects.toThrow("Unrecognized resumed stranded scope");
  const chosen = await readReviewedStrandedFile(dir, true);
  expect(chosen.file).toBe(resumed);
  expect(chosen.snapshot.bytes).toBe("resumed");
  await expect(assertReviewedStrandedFile(chosen.file, chosen.snapshot)).resolves.toBeUndefined();
  await rename(resumed, path.join(dir, "retired-review"));
  await writeFile(resumed, "resumed", { mode: 0o600 });
  await expect(assertReviewedStrandedFile(chosen.file, chosen.snapshot)).rejects.toThrow("review disappeared");
});
