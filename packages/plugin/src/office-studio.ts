import { z } from "zod";
import { isStudioFormula } from "./studio-formulas.js";
import { defineRpc } from "./rpc.js";

export const STUDIO_FILE_MAX_BYTES = 1024 * 1024;
export const STUDIO_MAX_ROWS = 1000;
export const STUDIO_MAX_COLUMNS = 100;
export const STUDIO_MAX_ITEMS = 100;
export const STUDIO_MAX_SHEETS = 20;

export const StudioKindSchema = z.enum(["workbook", "document", "presentation"]);
export const StudioTitleSchema = z.string().trim().min(1).max(160);
const sheetName = z
  .string()
  .trim()
  .min(1)
  .max(31)
  .refine(
    (name) =>
      !/[\\/?*\[\]:\u0000-\u001f]/.test(name) &&
      !name.startsWith("'") &&
      !name.endsWith("'") &&
      name.toLowerCase() !== "history",
  );
const text = z.string().max(16384);
const cellValue = z.union([
  z.string().max(4096),
  z.number().refine((value) => value === 0 || Math.abs(value) >= 2.2250738585072014e-308),
  z
    .object({
      formula: z
        .string()
        .refine(isStudioFormula, "Use a cell reference, SUM or AVERAGE with supported cell ranges"),
    })
    .strict(),
]);
export type StudioCell = z.infer<typeof cellValue>;
const index = z
  .number()
  .int()
  .min(0)
  .max(STUDIO_MAX_ITEMS - 1);
const sheetIndex = z
  .number()
  .int()
  .min(0)
  .max(STUDIO_MAX_SHEETS - 1);
const cellAddress = z
  .string()
  .regex(/^[A-Z]{1,2}[1-9][0-9]{0,3}$/)
  .refine((address) => {
    const split = address.search(/[0-9]/);
    const col = [...address.slice(0, split)].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
    return col <= STUDIO_MAX_COLUMNS && Number(address.slice(split)) <= STUDIO_MAX_ROWS;
  });
const cells = z.record(cellAddress, cellValue).refine((map) => Object.keys(map).length <= 10000);
const slide = z.object({ title: z.string().max(300), body: text }).strict();

export const StudioContentSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("workbook"),
      sheets: z
        .array(z.object({ name: sheetName, cells }).strict())
        .min(1)
        .max(STUDIO_MAX_SHEETS)
        .refine(
          (sheets) =>
            new Set(sheets.map((sheet) => sheet.name.toLowerCase())).size === sheets.length,
        ),
    })
    .strict(),
  z
    .object({ kind: z.literal("document"), paragraphs: z.array(text).min(1).max(STUDIO_MAX_ITEMS) })
    .strict(),
  z
    .object({
      kind: z.literal("presentation"),
      slides: z.array(slide).min(1).max(STUDIO_MAX_ITEMS),
    })
    .strict(),
]);

export const StudioEditSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("cells"),
      sheet: sheetIndex,
      cells: z.record(cellAddress, cellValue).refine((map) => {
        const size = Object.keys(map).length;
        return size > 0 && size <= 500;
      }),
    })
    .strict(),
  z.object({ type: z.literal("addSheet"), name: sheetName }).strict(),
  z.object({ type: z.literal("paragraph"), index, text }).strict(),
  z.object({ type: z.literal("addParagraph"), text }).strict(),
  z.object({ type: z.literal("slide"), index, ...slide.shape }).strict(),
  z.object({ type: z.literal("addSlide"), ...slide.shape }).strict(),
]);

const revision = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER - 1);
export const StudioDocumentSchema = z
  .object({
    version: z.literal(1),
    revision,
    title: StudioTitleSchema,
    content: StudioContentSchema,
    originalPath: z
      .string()
      .min(1)
      .max(4096)
      .refine(
        (file) =>
          !file.startsWith("/") &&
          !file.includes("\\") &&
          !file.includes("\u0000") &&
          !/^[a-z]:/i.test(file) &&
          file.split("/").every((part) => part && part !== "." && part !== ".."),
      )
      .optional(),
    lastEdit: z
      .object({ actor: z.enum(["user", "agent"]), edit: StudioEditSchema })
      .strict()
      .optional(),
  })
  .strict()
  .refine((document) => {
    if (!document.originalPath) return true;
    const extension = { workbook: ".xlsx", document: ".docx", presentation: ".pptx" };
    return document.originalPath.toLowerCase().endsWith(extension[document.content.kind]);
  }, "The linked original must match the Studio document format");

export type StudioDocument = z.infer<typeof StudioDocumentSchema>;
export type StudioContent = z.infer<typeof StudioContentSchema>;
export type StudioEdit = z.infer<typeof StudioEditSchema>;

const target = {
  workspaceId: z.string().min(1).max(256),
  path: z.string().min(1).max(4096),
  revision,
};
export const studioApplyRpc = defineRpc({
  name: "studio.apply",
  input: z.object({ ...target, edit: StudioEditSchema }).strict(),
  output: StudioDocumentSchema,
});
export const studioExportRpc = defineRpc({
  name: "studio.export",
  input: z.object(target).strict(),
  output: z.object({ path: z.string().min(1).max(4096) }).strict(),
});
