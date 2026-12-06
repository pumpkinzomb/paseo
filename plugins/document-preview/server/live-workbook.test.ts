import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { LIVE_WORKBOOK_MAX_BYTES } from "@getpaseo/plugin";
import { renderLiveWorkbook, resolveLiveWorkspaceWorkbook } from "./live-workbook";

const fixture = new URL("../test/workbook.xlsx", import.meta.url);

it("reuses the Office renderer and cleans only its temporary copy", async () => {
  const bytes = await readFile(fixture);
  let scratch = "";
  const response = await renderLiveWorkbook(bytes, async (source, _output, format) => {
    scratch = path.dirname(source);
    expect(format).toBe("xlsx");
    expect(await readFile(source)).toEqual(bytes);
    return {
      content: {
        kind: "workbook",
        renderer: "macos-quicklook",
        sheets: [{ name: "Budget", html: "<table><tr><td>42</td></tr></table>" }],
      },
      missingResources: false,
    };
  });
  expect(response.content.sheets[0].name).toBe("Budget");
  await expect(readFile(path.join(scratch, "workbook.xlsx"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readFile(fixture)).toEqual(bytes);
});

it("rejects malformed and oversized workbooks before an OS render", async () => {
  const render = vi.fn();
  await expect(
    renderLiveWorkbook(new Uint8Array(LIVE_WORKBOOK_MAX_BYTES + 1), render),
  ).rejects.toThrow();
  await expect(
    renderLiveWorkbook(Buffer.from("<html>not a file</html>"), render),
  ).rejects.toThrow();
  const bytes = await readFile(fixture);
  // Appending junk changes the archive's bounded ZIP trailer.
  await expect(
    renderLiveWorkbook(Buffer.concat([bytes, Buffer.alloc(66000)]), render),
  ).rejects.toThrow();
  expect(render).not.toHaveBeenCalled();
});

it("links the same physical workspace XLSX and refuses aliases and outside files", async () => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "live-workbook-test-")));
  try {
    const source = path.join(home, "Budget.xlsx");
    await writeFile(source, await readFile(fixture));
    await symlink(source, path.join(home, "Alias.xlsx"));
    expect(await resolveLiveWorkspaceWorkbook(home, "Budget.xlsx")).toBe(source);
    await expect(resolveLiveWorkspaceWorkbook(home, "Alias.xlsx")).rejects.toThrow();
    await expect(resolveLiveWorkspaceWorkbook(home, "../Outside.xlsx")).rejects.toThrow();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "darwin")(
  "renders actual saved workbook sheets through Quick Look",
  async () => {
    const result = await renderLiveWorkbook(await readFile(fixture));
    expect(result.content.sheets.length).toBeGreaterThan(1);
    expect(result.content.sheets[0].html).toContain("<table");
  },
);
