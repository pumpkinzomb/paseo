import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  link,
  symlink,
  unlink,
  writeFile,
  readFile,
  readdir,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyStudioEdit,
  createStudioDocument,
  exportStudioDocument,
  readStudioDocument,
} from "./studio-storage.js";

let root: string;
beforeEach(async () => {
  root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "paseo-office-studio-"))
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("Office Studio storage", () => {
  it("creates LWW-independent source files and tracks author and only committed revisions", async () => {
    const result = await createStudioDocument(root, "오늘 계획", "workbook");
    expect(result.path).toMatch(
      /^Office Studio\/studio-[a-f0-9-]+\.paseostudio$/
    );
    const edit = {
      type: "cells",
      sheet: 0,
      cells: { A1: "alpha", CV1000: "omega" },
    } as const;
    const first = await applyStudioEdit(root, result.path, 0, edit, "agent");
    expect(first.revision).toBe(1);
    expect(first.lastEdit).toEqual({ actor: "agent", edit });
    const absolute = path.join(root, result.path);
    const second = await applyStudioEdit(
      root,
      absolute,
      1,
      { type: "cells", sheet: 0, cells: { A1: "" } },
      "user"
    );
    expect(second.content).toEqual({
      kind: "workbook",
      sheets: [{ name: "Sheet1", cells: { CV1000: "omega" } }],
    });
    expect(await readStudioDocument(root, result.path)).toEqual(second);
    expect(await readdir(path.dirname(absolute))).toEqual([
      path.basename(absolute),
    ]);
  });

  it("lets only one of two stale edits win, and does not poison the queue", async () => {
    const source = await createStudioDocument(root, "Notes", "document");
    const write = (text: string) =>
      applyStudioEdit(
        root,
        source.path,
        0,
        { type: "paragraph", index: 0, text },
        "user"
      );
    const results = await Promise.allSettled([write("first"), write("second")]);
    const success = results.find((value) => value.status === "fulfilled");
    expect(
      results.filter((value) => value.status === "fulfilled")
    ).toHaveLength(1);
    expect(
      results.filter((value) => value.status === "rejected")
    ).toMatchObject([
      {
        reason: expect.objectContaining({
          message: expect.stringMatching(/revision conflict/),
        }),
      },
    ]);
    expect(await readStudioDocument(root, source.path)).toEqual(success?.value);
    expect(
      (
        await applyStudioEdit(
          root,
          source.path,
          1,
          { type: "addParagraph", text: "last" },
          "agent"
        )
      ).revision
    ).toBe(2);
  });

  it("rejects invalid format, positional edits, duplicate names, out-of-range cells and storage overflow", async () => {
    const source = await createStudioDocument(root, "Budget", "workbook");
    await expect(
      applyStudioEdit(
        root,
        source.path,
        0,
        { type: "slide", index: 0, title: "other", body: "" },
        "agent"
      )
    ).rejects.toThrow(/format/);
    await expect(
      applyStudioEdit(
        root,
        source.path,
        0,
        { type: "cells", sheet: 1, cells: { A1: "no sheet" } },
        "agent"
      )
    ).rejects.toThrow(/index/);
    await expect(
      applyStudioEdit(
        root,
        source.path,
        0,
        { type: "addSheet", name: " sheet1 " },
        "agent"
      )
    ).rejects.toThrow(/already exists/);
    await expect(
      applyStudioEdit(
        root,
        source.path,
        0,
        { type: "cells", sheet: 0, cells: { CW1000: "no" } },
        "agent"
      )
    ).rejects.toThrow();
    const cells = Object.fromEntries(
      Array.from({ length: 130 }, (_, i) => [`A${i + 1}`, "a".repeat(4096)])
    );
    await expect(
      applyStudioEdit(
        root,
        source.path,
        0,
        { type: "cells", sheet: 0, cells },
        "agent"
      )
    ).rejects.toThrow(/size limit/);
    expect(await readStudioDocument(root, source.path)).toEqual(
      source.document
    );
  });

  it("creates immutable revision-scoped Office exports for all formats", async () => {
    for (const [kind, extension] of [
      ["workbook", "xlsx"],
      ["document", "docx"],
      ["presentation", "pptx"],
    ] as const) {
      const source = await createStudioDocument(root, kind, kind);
      await expect(exportStudioDocument(root, source.path, 1)).rejects.toThrow(
        /revision conflict/
      );
      const exported = await exportStudioDocument(root, source.path, 0);
      expect(exported.path).toMatch(new RegExp(`-r0\\.${extension}$`));
      expect(
        (await readFile(path.join(root, exported.path)))
          .subarray(0, 2)
          .toString()
      ).toBe("PK");
      expect(await exportStudioDocument(root, source.path, 0)).toEqual(
        exported
      );
      await writeFile(path.join(root, exported.path), "existing");
      await expect(exportStudioDocument(root, source.path, 0)).rejects.toThrow(
        /already exists/
      );
      expect(await readFile(path.join(root, exported.path), "utf8")).toBe(
        "existing"
      );
      expect(await readStudioDocument(root, source.path)).toEqual(
        source.document
      );
    }
    expect(await readdir(path.join(root, "Office Studio"))).toHaveLength(6);
  });

  it("keeps an optional physical original read-only and rejects mismatching or redirected sources", async () => {
    const original = path.join(root, "brief.DOCX");
    await writeFile(original, "do not overwrite");
    const source = await createStudioDocument(
      root,
      "Draft",
      "document",
      original
    );
    expect(source.document.originalPath).toBe("brief.DOCX");
    const edited = await applyStudioEdit(
      root,
      source.path,
      0,
      { type: "paragraph", index: 0, text: "new" },
      "user"
    );
    expect(edited.originalPath).toBe("brief.DOCX");
    const exported = await exportStudioDocument(root, source.path, 1);
    expect(exported.path).not.toBe("brief.DOCX");
    expect(await readFile(original, "utf8")).toBe("do not overwrite");
    await expect(
      createStudioDocument(root, "Wrong", "presentation", original)
    ).rejects.toThrow(/matching Office/);
    await expect(
      createStudioDocument(root, "Outside", "document", "../other.docx")
    ).rejects.toThrow(/inside this workspace/);
    await symlink(original, path.join(root, "alias.docx"));
    await expect(
      createStudioDocument(root, "Alias", "document", "alias.docx")
    ).rejects.toThrow(/canonical physical/);
  });

  it("rejects linked directories, documents, export destinations and non-exact paths", async () => {
    const workspace = path.join(root, "workspace");
    const elsewhere = path.join(root, "elsewhere");
    await mkdir(workspace);
    await mkdir(elsewhere);
    const alias = path.join(root, "alias");
    await symlink(workspace, alias, "dir");
    await expect(
      createStudioDocument(alias, "Notes", "document")
    ).rejects.toThrow(/canonical/);
    const studio = path.join(workspace, "Office Studio");
    await symlink(elsewhere, studio, "dir");
    await expect(
      createStudioDocument(workspace, "Notes", "document")
    ).rejects.toThrow(/canonical/);
    expect(await readdir(elsewhere)).toEqual([]);
    await unlink(studio);

    const source = await createStudioDocument(workspace, "Notes", "document");
    const absolute = path.join(workspace, source.path);
    await expect(
      readStudioDocument(workspace, `./${source.path}`)
    ).rejects.toThrow(/Invalid Studio/);
    await expect(
      readStudioDocument(workspace, `../workspace/${source.path}`)
    ).rejects.toThrow(/Invalid Studio/);
    const outside = path.join(elsewhere, "data");
    await writeFile(outside, "unchanged");
    await symlink(outside, absolute.replace(/\.paseostudio$/, "-r0.docx"));
    await expect(
      exportStudioDocument(workspace, source.path, 0)
    ).rejects.toThrow();
    await unlink(absolute);
    await symlink(outside, absolute);
    await expect(readStudioDocument(workspace, source.path)).rejects.toThrow();
    await unlink(absolute);
    await link(outside, absolute);
    await expect(
      applyStudioEdit(
        workspace,
        source.path,
        0,
        { type: "addParagraph", text: "denied" },
        "user"
      )
    ).rejects.toThrow();
    expect(await readFile(outside, "utf8")).toBe("unchanged");
    expect(
      (await readdir(studio)).every((item) => !item.startsWith(".pending-"))
    ).toBe(true);
  });
});
