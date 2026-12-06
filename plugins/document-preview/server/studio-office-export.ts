import { deflateRawSync } from "node:zlib";

import {
  createStudioFormulaEvaluator,
  studioExcelFormula,
  type StudioCell,
  type StudioContent,
} from "@getpaseo/plugin";

const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const spreadsheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const drawing = "http://schemas.openxmlformats.org/drawingml/2006/main";
const presentation = "http://schemas.openxmlformats.org/presentationml/2006/main";
const media = "application/vnd.openxmlformats-officedocument.";
const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const entities: Record<string, string> = {
  "<": "&lt;",
  ">": "&gt;",
  "&": "&amp;",
  '"': "&quot;",
  "'": "&apos;",
  "\n": "&#10;",
  "\r": "&#13;",
  "\t": "&#9;",
};
function xml(text: string): string {
  // Disallow code points which would make the whole XML part unreadable, including lone surrogates.
  return text
    .replace(/[^\x09\x0a\x0d\x20-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "\ufffd")
    .replace(/[<>&"'\n\r\t]/g, (char) => entities[char]);
}
function sheetText(text: string): string {
  // SpreadsheetML recognizes _xHHHH_ independently of XML character references.
  return xml(text.replace(/_x[0-9a-f]{4}_/gi, (match) => "_x005F_" + match.slice(1)));
}
function renderWorkbookCell(
  address: string,
  value: StudioCell,
  calculated: ReturnType<ReturnType<typeof createStudioFormulaEvaluator>>,
) {
  if (typeof value === "number") return `<c r="${address}"><v>${value}</v></c>`;
  if (typeof value === "string")
    return `<c r="${address}" t="inlineStr"><is><t xml:space="preserve">${sheetText(value)}</t></is></c>`;
  const formula = xml(studioExcelFormula(value.formula));
  if (typeof calculated === "number")
    return `<c r="${address}"><f>${formula}</f><v>${calculated}</v></c>`;
  if (typeof calculated === "string")
    return `<c r="${address}" t="str"><f>${formula}</f><v>${sheetText(calculated)}</v></c>`;
  return `<c r="${address}" t="e"><f>${formula}</f><v>${calculated?.error ?? "#VALUE!"}</v></c>`;
}
function relationships(items: [string, string][]): string {
  return `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(
      ([type, target], i) =>
        `<Relationship Id="rId${i + 1}" Type="${rel}/${type}" Target="${target}"/>`,
    )
    .join("")}</Relationships>`;
}

const crcTable = Array.from({ length: 256 }, (_, initial) => {
  let n = initial;
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n;
});
/** ZIP32 encoder for small generated Office packages, with deterministic, internal ASCII names. */
function zip(parts: Map<string, string>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, xmlPart] of parts) {
    const filename = Buffer.from(name);
    const raw = Buffer.from(declaration + xmlPart);
    const compressed = deflateRawSync(raw);
    let crc = 0xffffffff;
    for (const byte of raw) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(33, 12); // DOS date: 1980-01-01
    header.writeUInt32LE((crc ^ 0xffffffff) >>> 0, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    header.copy(entry, 6, 4, 28);
    entry.writeUInt32LE(offset, 42);
    local.push(header, filename, compressed);
    central.push(entry, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(parts.size, 8);
  end.writeUInt16LE(parts.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
function colIndex(name: string): number {
  return [...name].reduce((total, char) => total * 26 + char.charCodeAt(0) - 64, 0);
}

const group =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
const colorMap =
  'accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" bg1="lt1" bg2="lt2" folHlink="folHlink" hlink="hlink" tx1="dk1" tx2="dk2"';
const slideNs = `xmlns:p="${presentation}" xmlns:a="${drawing}" xmlns:r="${rel}"`;
const themeColors = {
  dk1: "102033",
  lt1: "FFFFFF",
  dk2: "24344B",
  lt2: "EEF3FA",
  accent1: "2563EB",
  accent2: "047857",
  accent3: "B45309",
  accent4: "7C3AED",
  accent5: "0E7490",
  accent6: "BE185D",
  hlink: "2563EB",
  folHlink: "7C3AED",
};
const font = '<a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/>';
const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
const theme = `<a:theme xmlns:a="${drawing}" name="Paseo"><a:themeElements><a:clrScheme name="Paseo">${Object.entries(
  themeColors,
)
  .map(([key, val]) => `<a:${key}><a:srgbClr val="${val}"/></a:${key}>`)
  .join(
    "",
  )}</a:clrScheme><a:fontScheme name="Paseo"><a:majorFont>${font}</a:majorFont><a:minorFont>${font}</a:minorFont></a:fontScheme><a:fmtScheme name="Paseo"><a:fillStyleLst>${fill.repeat(
  3,
)}</a:fillStyleLst><a:lnStyleLst>${[6350, 12700, 19050]
  .map((width) => `<a:ln w="${width}">${fill}</a:ln>`)
  .join(
    "",
  )}</a:lnStyleLst><a:effectStyleLst>${"<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(
  3,
)}</a:effectStyleLst><a:bgFillStyleLst>${fill.repeat(
  3,
)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
function slideShape(
  name: "Title" | "Body",
  id: number,
  text: string,
  top: number,
  height: number,
  fontSize: number,
): string {
  const paragraphs = text
    .split(/\r\n?|\n/)
    .map(
      (line) =>
        `<a:p><a:r><a:rPr sz="${fontSize}"${
          name === "Title" ? ' b="1"' : ""
        }/><a:t>${xml(line)}</a:t></a:r></a:p>`,
    )
    .join("");
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="609600" y="${top}"/><a:ext cx="10972800" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr><p:txBody><a:bodyPr wrap="square"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paragraphs}</p:txBody></p:sp>`;
}

/** Export text in its native Office format without creating formulas, macros, or external references. */
export function exportStudioOffice(content: StudioContent): Buffer {
  const parts = new Map<string, string>();
  const overrides = new Map<string, string>();
  function part(path: string, type: string, body: string) {
    parts.set(path, body);
    overrides.set(path, media + type + "+xml");
  }
  let root: string;
  switch (content.kind) {
    case "workbook": {
      root = "xl/workbook.xml";
      const sheets = content.sheets.length ? content.sheets : [{ name: "Sheet1", cells: {} }];
      const names = new Set<string>();
      const calculate = createStudioFormulaEvaluator(sheets);
      const entries = sheets.map(({ name, cells }, index) => {
        const unsuffixed = name
          .replace(/[\\/\[\]*?:]/g, " ")
          .trim()
          .replace(/^'+|'+$/g, "")
          .trim();
        // Truncate by Office's UTF-16 width without splitting surrogate pairs.
        const truncate = (value: string, max: number) =>
          value.slice(0, max).replace(/[\ud800-\udbff]$/, "");
        const base =
          unsuffixed && unsuffixed.toLowerCase() !== "history" ? unsuffixed : `Sheet${index + 1}`;
        let sheetName = truncate(base, 31).replace(/'+$/, "");
        for (let i = 2; names.has(sheetName.toLowerCase()); i++) {
          const suffix = ` (${i})`;
          sheetName = truncate(base, 31 - suffix.length) + suffix;
        }
        names.add(sheetName.toLowerCase());
        const rows = new Map<number, { col: number; address: string; value: StudioCell }[]>();
        for (const [address, value] of Object.entries(cells)) {
          const m = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(address);
          if (!m) throw new RangeError("Invalid workbook cell address");
          const col = colIndex(m[1]),
            row = Number(m[2]);
          if (col > 16384 || row > 1048576) throw new RangeError("Invalid workbook cell address");
          if (!rows.has(row)) rows.set(row, []);
          rows.get(row)!.push({ col, address, value });
        }
        const data = [...rows]
          .sort(([a], [b]) => a - b)
          .map(
            ([row, values]) =>
              `<row r="${row}">${values
                .sort((a, b) => a.col - b.col)
                .map(({ address, value }) =>
                  renderWorkbookCell(
                    address,
                    value,
                    typeof value === "object" ? calculate(index, address) : undefined,
                  ),
                )
                .join("")}</row>`,
          )
          .join("");
        part(
          `xl/worksheets/sheet${index + 1}.xml`,
          "spreadsheetml.worksheet",
          `<worksheet xmlns="${spreadsheet}"><sheetData>${data}</sheetData></worksheet>`,
        );
        return `<sheet name="${sheetText(sheetName)}" sheetId="${
          index + 1
        }" r:id="rId${index + 1}"/>`;
      });
      part(
        root,
        "spreadsheetml.sheet.main",
        `<workbook xmlns="${spreadsheet}" xmlns:r="${rel}"><sheets>${entries.join(
          "",
        )}</sheets><calcPr calcMode="auto" fullCalcOnLoad="1"/></workbook>`,
      );
      parts.set(
        "xl/_rels/workbook.xml.rels",
        relationships(sheets.map((_, i) => ["worksheet", `worksheets/sheet${i + 1}.xml`])),
      );
      break;
    }
    case "document": {
      root = "word/document.xml";
      const paragraphs = content.paragraphs.map((paragraph) => {
        const children = paragraph
          .split(/(\r\n?|\n|\t)/)
          .map((part) =>
            part === "\t"
              ? "<w:tab/>"
              : /[\r\n]/.test(part)
                ? "<w:br/>"
                : `<w:t xml:space="preserve">${xml(part)}</w:t>`,
          )
          .join("");
        return `<w:p><w:r>${children}</w:r></w:p>`;
      });
      part(
        root,
        "wordprocessingml.document.main",
        `<w:document xmlns:w="${word}"><w:body>${
          paragraphs.join("") || "<w:p/>"
        }<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`,
      );
      break;
    }
    case "presentation": {
      root = "ppt/presentation.xml";
      const slides = content.slides.length ? content.slides : [{ title: "", body: "" }];
      const entries = slides.map(({ title, body }, i) => {
        const n = i + 1;
        part(
          `ppt/slides/slide${n}.xml`,
          "presentationml.slide",
          `<p:sld ${slideNs}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${group}${slideShape(
            "Title",
            2,
            title,
            457200,
            1143000,
            3400,
          )}${slideShape(
            "Body",
            3,
            body,
            1828800,
            4572000,
            2000,
          )}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`,
        );
        parts.set(
          `ppt/slides/_rels/slide${n}.xml.rels`,
          relationships([["slideLayout", "../slideLayouts/slideLayout1.xml"]]),
        );
        return `<p:sldId id="${256 + i}" r:id="rId${n + 1}"/>`;
      });
      part(
        root,
        "presentationml.presentation.main",
        `<p:presentation ${slideNs}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${entries.join(
          "",
        )}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
      );
      parts.set(
        "ppt/_rels/presentation.xml.rels",
        relationships([
          ["slideMaster", "slideMasters/slideMaster1.xml"],
          ...slides.map((_, i): [string, string] => ["slide", `slides/slide${i + 1}.xml`]),
        ]),
      );
      part(
        "ppt/slideMasters/slideMaster1.xml",
        "presentationml.slideMaster",
        `<p:sldMaster ${slideNs}><p:cSld><p:spTree>${group}</p:spTree></p:cSld><p:clrMap ${colorMap}/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
      );
      parts.set(
        "ppt/slideMasters/_rels/slideMaster1.xml.rels",
        relationships([
          ["slideLayout", "../slideLayouts/slideLayout1.xml"],
          ["theme", "../theme/theme1.xml"],
        ]),
      );
      part(
        "ppt/slideLayouts/slideLayout1.xml",
        "presentationml.slideLayout",
        `<p:sldLayout ${slideNs} type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${group}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
      );
      parts.set(
        "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
        relationships([["slideMaster", "../slideMasters/slideMaster1.xml"]]),
      );
      parts.set("ppt/theme/theme1.xml", theme);
      overrides.set(
        "ppt/theme/theme1.xml",
        "application/vnd.openxmlformats-officedocument.theme+xml",
      );
      break;
    }
  }
  parts.set("_rels/.rels", relationships([["officeDocument", root]]));
  parts.set(
    "[Content_Types].xml",
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${[
      ...overrides,
    ]
      .map(([path, type]) => `<Override PartName="/${path}" ContentType="${type}"/>`)
      .join("")}</Types>`,
  );
  return zip(parts);
}
