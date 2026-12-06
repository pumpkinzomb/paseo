import path from "node:path";
import { realpath } from "node:fs/promises";
import { z } from "zod";
import {
  createStudioFormulaEvaluator,
  StudioEditSchema,
  StudioKindSchema,
  StudioTitleSchema,
  studioApplyRpc,
  studioExportRpc,
  type StudioDocument,
} from "@getpaseo/plugin";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import {
  applyStudioEdit,
  createStudioDocument,
  exportStudioDocument,
  readStudioDocument,
} from "./studio-storage.js";

const file = z.string().min(1).max(4096);
const revision = studioExportRpc.input.shape.revision;
async function workspaceRoot(paseo: PaseoApi, workspaceId: string | null, agentCwd?: string) {
  if (!workspaceId) throw Error("Office Studio requires an active Paseo workspace");
  const workspace = await paseo.workspaces.ref(workspaceId).refresh();
  if (!workspace || workspace.id !== workspaceId || !workspace.workspaceDirectory)
    throw Error("Office Studio workspace is unavailable");
  const root = await realpath(workspace.workspaceDirectory);
  if (agentCwd) {
    const cwd = await realpath(agentCwd);
    if (cwd !== root && !cwd.startsWith(root + path.sep))
      throw Error("This agent cannot access the Office Studio workspace");
  }
  return root;
}

function revisionResult(document: StudioDocument) {
  return { title: document.title, kind: document.content.kind, revision: document.revision };
}
function card(root: string, target: string, title: string) {
  return `:codex-file-citation{path=${JSON.stringify(
    path.resolve(root, target),
  )} title=${JSON.stringify(title)} purpose="output"}`;
}
function summarize(document: StudioDocument) {
  const { content } = document;
  return {
    ...revisionResult(document),
    ...(content.kind === "workbook"
      ? {
          sheets: content.sheets.map((sheet, index) => ({
            index,
            name: sheet.name,
            cells: Object.keys(sheet.cells).length,
          })),
        }
      : content.kind === "document"
        ? { paragraphCount: content.paragraphs.length }
        : { slideCount: content.slides.length }),
  };
}

const create = defineAgentTool({
  name: "create_office_studio",
  title: "Create an editable Office Studio document",
  description:
    "Create a workspace-owned live workbook, document or slide deck. Use it when the user wants to see edits as they happen or edit the same content in Paseo. Return the exact file card citation on its own line early so the user can open the shared editor. Use edit_office_studio for changes; do not write the internal file with shell tools. Optional originalPath attaches an existing matching local Office file as an open-original reference only, not as import or write-back.",
  input: z
    .object({ title: StudioTitleSchema, kind: StudioKindSchema, originalPath: file.optional() })
    .strict(),
  async execute(input, { agent, paseo, signal }) {
    const root = await workspaceRoot(paseo, agent.workspaceId, agent.cwd);
    signal.throwIfAborted();
    const result = await createStudioDocument(root, input.title, input.kind, input.originalPath);
    const citation = card(root, result.path, result.document.title);
    return {
      text: citation,
      structuredContent: { ...summarize(result.document), path: result.path, citation },
    };
  },
});

const read = defineAgentTool({
  name: "read_office_studio",
  title: "Read Office Studio content and revision",
  description:
    "Read the current revision and a bounded page of workbook cells, paragraphs or slides. For a workbook, set sheet to the zero-based sheet index; omit it to list all tabs and read the first. Use offset and returned nextOffset for more entries. Always re-read after a revision conflict and preserve user changes.",
  input: z
    .object({
      path: file,
      sheet: z.number().int().min(0).max(19).default(0),
      offset: z.number().int().min(0).max(10000).default(0),
      limit: z.number().int().min(1).max(40).default(15),
    })
    .strict(),
  async execute(input, { agent, paseo, signal }) {
    const root = await workspaceRoot(paseo, agent.workspaceId, agent.cwd);
    signal.throwIfAborted();
    const document = await readStudioDocument(root, input.path);
    const { content } = document;
    const calculate =
      content.kind === "workbook" ? createStudioFormulaEvaluator(content.sheets) : null;
    const rows =
      content.kind === "workbook"
        ? Object.entries(content.sheets[input.sheet]?.cells ?? {}).map(([address, value]) => ({
            address,
            value,
          }))
        : content.kind === "document"
          ? content.paragraphs.map((text, index) => ({ index, text }))
          : content.slides.map((slide, index) => ({ index, ...slide }));
    let bytes = 0;
    const entries = [];
    for (const row of rows.slice(input.offset, input.offset + input.limit)) {
      const entry =
        "address" in row && typeof row.value === "object"
          ? { ...row, calculated: calculate?.(input.sheet, row.address) }
          : row;
      bytes += Buffer.byteLength(JSON.stringify(entry));
      if (bytes > 96 * 1024 && entries.length > 0) break;
      entries.push(entry);
    }
    const next = input.offset + entries.length;
    const result = {
      ...summarize(document),
      entries,
      nextOffset: next < rows.length ? next : null,
      ...(content.kind === "workbook" ? { sheet: input.sheet } : {}),
    };
    return { text: JSON.stringify(result), structuredContent: result };
  },
});

const edit = defineAgentTool({
  name: "edit_office_studio",
  title: "Change cells, text or slides live in Office Studio",
  description:
    'Apply one actual edit or cell batch to an existing Studio file in this workspace. The right-side editor shows successful changes immediately. Use the returned revision for the next edit; a stale revision conflicts, so re-read and respect user changes rather than overwriting. For workbook cells send a JSON number for numeric inputs, a string for literal text, or {"formula":"=SUM(A1:A10)"} for a real formula. Supported: cell references including other sheets, SUM and AVERAGE with cell references or ranges. Empty text clears a cell. Indices are zero-based. This never edits a linked original.',
  input: z.object({ path: file, revision, edit: StudioEditSchema }).strict(),
  async execute(input, { agent, paseo, signal }) {
    const root = await workspaceRoot(paseo, agent.workspaceId, agent.cwd);
    signal.throwIfAborted();
    const document = await applyStudioEdit(root, input.path, input.revision, input.edit, "agent");
    const result = summarize(document);
    return {
      text: `Updated Office Studio revision ${result.revision}.`,
      structuredContent: result,
    };
  },
});

const exportTool = defineAgentTool({
  name: "export_office_studio",
  title: "Export editable Office Studio content as XLSX, DOCX or PPTX",
  description:
    "Export an exact revision of a workspace-owned Studio file as a new editable Office file. Never overwrites a linked original. Return the exact citation on its own line when sending the export to the user.",
  input: z.object({ path: file, revision }).strict(),
  async execute(input, { agent, paseo, signal }) {
    const root = await workspaceRoot(paseo, agent.workspaceId, agent.cwd);
    signal.throwIfAborted();
    const result = await exportStudioDocument(root, input.path, input.revision);
    const citation = card(root, result.path, path.basename(result.path));
    return { text: citation, structuredContent: { ...result, citation } };
  },
});

export const officeStudioTools = [create, read, edit, exportTool];
export function registerOfficeStudioHandlers(server: PluginServerContext) {
  server.handle(studioApplyRpc, async (input, { paseo }) =>
    applyStudioEdit(
      await workspaceRoot(paseo, input.workspaceId),
      input.path,
      input.revision,
      input.edit,
      "user",
    ),
  );
  server.handle(studioExportRpc, async (input, { paseo }) =>
    exportStudioDocument(await workspaceRoot(paseo, input.workspaceId), input.path, input.revision),
  );
}
