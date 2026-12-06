import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  copyAttachmentFileToManagedStorage,
  deleteManagedAttachmentFile,
  garbageCollectManagedAttachmentFiles,
  readManagedFileBase64,
  writeAttachmentBase64,
} from "./attachments";

const originalPaseoHome = process.env.PASEO_HOME;
let testHome: string | null = null;

async function useTempPaseoHome(): Promise<string> {
  testHome = await mkdtemp(path.join(os.tmpdir(), "paseo-desktop-attachments-"));
  process.env.PASEO_HOME = testHome;
  return testHome;
}

describe("desktop attachment files", () => {
  afterEach(async () => {
    if (originalPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = originalPaseoHome;
    }

    if (testHome) {
      await rm(testHome, { recursive: true, force: true });
      testHome = null;
    }
  });

  it("accepts dot-prefixed picker extensions for managed copies", async () => {
    const paseoHome = await useTempPaseoHome();
    const sourcePath = path.join(paseoHome, "report.md");
    await writeFile(sourcePath, "# Report\n");

    const result = await copyAttachmentFileToManagedStorage({
      attachmentId: "att_markdown",
      sourcePath,
      extension: ".md",
    });

    expect(result).toEqual({
      path: path.join(paseoHome, "desktop-attachments", "att_markdown.md"),
      byteSize: 9,
    });
    await expect(readFile(result.path, "utf8")).resolves.toBe("# Report\n");
  });

  it("preserves bytes from repeated clipboard and image chooser operations in the same desktop home", async () => {
    const paseohome = await useTempPaseoHome();
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const sourcePath = path.join(paseohome, "스크린샷 2026-12-03 18.00.00.png");
    await writeFile(sourcePath, Buffer.from(png, "base64"));

    const [first, picked, second] = await Promise.all([
      writeAttachmentBase64({ attachmentId: "first", base64: png, extension: ".png" }),
      copyAttachmentFileToManagedStorage({ attachmentId: "picked", sourcePath, extension: ".png" }),
      writeAttachmentBase64({ attachmentId: "second", base64: png, extension: ".png" }),
    ]);
    expect(new Set([first.path, picked.path, second.path]).size).toBe(3);
    await expect(
      Promise.all([first, picked, second].map(({ path }) => readManagedFileBase64({ path }))),
    ).resolves.toEqual([png, png, png]);
  });

  it("does not collect a fresh image from a stale draft snapshot in another window", async () => {
    await useTempPaseoHome();
    const base64 = Buffer.from("image bytes").toString("base64");
    const first = await writeAttachmentBase64({ attachmentId: "first", base64 });
    const second = await writeAttachmentBase64({ attachmentId: "second", base64 });
    await expect(garbageCollectManagedAttachmentFiles({ referencedIds: [] })).resolves.toBe(0);
    await expect(readManagedFileBase64({ path: first.path })).resolves.toBe(base64);
    await expect(deleteManagedAttachmentFile({ path: second.path })).resolves.toBe(true);
    await expect(readManagedFileBase64({ path: second.path })).rejects.toMatchObject({
      code: "ENOENT",
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 10 * 60 * 1000 + 1000);
    try {
      await expect(
        garbageCollectManagedAttachmentFiles({ referencedIds: ["first"] }),
      ).resolves.toBe(0);
      await expect(garbageCollectManagedAttachmentFiles({ referencedIds: [] })).resolves.toBe(1);
      await expect(readManagedFileBase64({ path: first.path })).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("normalizes legacy bare extensions for managed copies", async () => {
    const paseoHome = await useTempPaseoHome();
    const sourcePath = path.join(paseoHome, "report.md");
    await writeFile(sourcePath, "# Report\n");

    const result = await copyAttachmentFileToManagedStorage({
      attachmentId: "att_markdown_legacy",
      sourcePath,
      extension: "md",
    });

    expect(result).toEqual({
      path: path.join(paseoHome, "desktop-attachments", "att_markdown_legacy.md"),
      byteSize: 9,
    });
    await expect(readFile(result.path, "utf8")).resolves.toBe("# Report\n");
  });
});
