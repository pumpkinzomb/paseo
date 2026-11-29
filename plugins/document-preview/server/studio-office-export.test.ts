import { inflateRawSync } from "node:zlib";
import { expect, it } from "vitest";
import { validateOfficeArchive } from "./office-zip";
import { exportStudioOffice } from "./studio-office-export";

function unzipParts(bytes: Buffer): Map<string, string> {
  const parts = new Map<string, string>();
  let at = 0;
  while (bytes.readUInt32LE(at) === 0x04034b50) {
    expect(bytes.readUInt16LE(at + 8)).toBe(8);
    const nameSize = bytes.readUInt16LE(at + 26);
    const nameAt = at + 30;
    const bodyAt = nameAt + nameSize + bytes.readUInt16LE(at + 28);
    at = bodyAt + bytes.readUInt32LE(at + 18);
    parts.set(
      bytes.toString("utf8", nameAt, nameAt + nameSize),
      inflateRawSync(bytes.subarray(bodyAt, at)).toString("utf8")
    );
  }
  return parts;
}

it("exports multisheet XLSX with sorted cells, safe sheet names and literal formula text", async () => {
  const bytes = exportStudioOffice({
    kind: "workbook",
    sheets: [
      {
        name: "Budget / R&D",
        cells: { C2: "=1+2", B1: " 안녕 & <tag> ", A1: "_x0041_" },
      },
      { name: "Budget   R&D", cells: { XFD1048576: "last" } },
    ],
  });
  await expect(validateOfficeArchive(bytes, "xlsx")).resolves.toBeUndefined();
  const parts = unzipParts(bytes);
  expect(parts.get("xl/workbook.xml")).toContain('name="Budget   R&amp;D (2)"');
  expect(parts.get("xl/_rels/workbook.xml.rels")).toContain(
    'Target="worksheets/sheet2.xml"'
  );
  const sheet = parts.get("xl/worksheets/sheet1.xml")!;
  expect(sheet.indexOf('r="A1"')).toBeLessThan(sheet.indexOf('r="B1"'));
  expect(sheet).toContain(
    'r="C2" t="inlineStr"><is><t xml:space="preserve">=1+2'
  );
  expect(sheet).not.toContain("<f>");
  expect(sheet).toContain(" 안녕 &amp; &lt;tag&gt; ");
  expect(sheet).toContain("_x005F_x0041_");
  expect(parts.get("xl/worksheets/sheet2.xml")).toContain('r="XFD1048576"');
  expect(() =>
    exportStudioOffice({
      kind: "workbook",
      sheets: [{ name: "A", cells: { XFE1: "no" } }],
    })
  ).toThrow(RangeError);
});

it("exports editable native DOCX paragraphs, tabs and line breaks", async () => {
  const bytes = exportStudioOffice({
    kind: "document",
    paragraphs: ["A & B\tC\r\nD", "", "둘째\0"],
  });
  await expect(validateOfficeArchive(bytes, "docx")).resolves.toBeUndefined();
  const document = unzipParts(bytes).get("word/document.xml")!;
  expect(document.match(/<w:p>/g)).toHaveLength(3);
  expect(document).toContain("A &amp; B</w:t><w:tab/>");
  expect(document).toContain("C</w:t><w:br/>");
  expect(document).toContain("둘째�");
});

it("exports editable native PPTX decks, including master/layout and ordered slide relationships", async () => {
  const bytes = exportStudioOffice({
    kind: "presentation",
    slides: [
      { title: "첫 장<&", body: "one\ntwo" },
      { title: "둘째", body: "three" },
    ],
  });
  await expect(validateOfficeArchive(bytes, "pptx")).resolves.toBeUndefined();
  const parts = unzipParts(bytes);
  expect(parts.get("ppt/slides/slide1.xml")).toContain("첫 장&lt;&amp;");
  expect(parts.get("ppt/slides/slide1.xml")).toContain("<a:t>two</a:t>");
  expect(parts.get("ppt/slides/slide2.xml")).toContain("<a:t>둘째</a:t>");
  expect(parts.get("ppt/_rels/presentation.xml.rels")).toContain('Id="rId3"');
  expect(parts.get("ppt/slides/_rels/slide1.xml.rels")).toContain(
    "slideLayout1.xml"
  );
  expect(parts.get("ppt/slideLayouts/_rels/slideLayout1.xml.rels")).toContain(
    "slideMaster1.xml"
  );
  expect(parts.get("ppt/slideMasters/_rels/slideMaster1.xml.rels")).toContain(
    "theme1.xml"
  );
});
