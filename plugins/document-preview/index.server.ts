import { TurnScratch } from "./server/turn-scratch.js";
import { officeStudioTools, registerOfficeStudioHandlers } from "./server/studio-tools.js";
import { z } from "zod";
import { liveWorkbookPreviewRpc } from "@getpaseo/plugin";
import { resolveLiveWorkspaceWorkbook, renderLiveWorkbook } from "./server/live-workbook.js";
import {
  defineAgentTool,
  prepareTaskArtifactDirectory,
  type PluginServerContext,
} from "@getpaseo/plugin/server";
import { publishPreview, validateExportUrl } from "./server/publish.js";
import { normalizeSourceUrl, saveDocumentSnapshot } from "./server/snapshot.js";

export const documentPreviewTool = defineAgentTool({
  name: "show_connected_document",
  title: "Show connected document preview",
  description:
    "Show a plain-text snapshot only when the user explicitly wants text. For faithful document pages or workbook tabs use show_rendered_file instead. FIRST read the actual document using the connected Docs/Sheets/Slides tool; pass only its verified title and text here. This tool saves a local plain-text snapshot in the agent workspace; it does NOT fetch the original, synchronize local edits, or prove freshness. After editing the original, read it again and call this tool again to refresh the same preview. Return the exact citation from the result on its own line in your reply. Never put credentials or tokens in the text or URL. For full fidelity Google editing, use the separate original link.",
  input: z.object({
    sourceUrl: z
      .string()
      .max(2048)
      .refine((value) => {
        try {
          normalizeSourceUrl(value);
          return true;
        } catch {
          return false;
        }
      }, "Expected a native Google document HTTPS URL"),
    title: z.string().trim().min(1).max(256),
    text: z.string().max(500_000),
    language: z
      .enum(["en", "ko"])
      .default("en")
      .describe("Preview chrome language; match the user language"),
  }),
  async execute(input, { agent, signal }) {
    const snapshot = await saveDocumentSnapshot({
      ...input,
      cwd: await taskDirectory(agent),
      capturedAt: new Date().toISOString(),
      signal,
    });
    const citation = `:codex-file-citation{path=${JSON.stringify(snapshot.path)} title=${JSON.stringify(snapshot.title)} purpose="output"}`;
    return {
      text: citation,
      structuredContent: { ...snapshot, citation, kind: "connected-document-snapshot" },
    };
  },
});

const previewFileSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("export"),
    url: z
      .string()
      .max(8192)
      .refine((value) => {
        try {
          validateExportUrl(value);
          return true;
        } catch {
          return false;
        }
      }, "Use the verified provider export file reference"),
  }),
  z.object({ kind: z.literal("workspace-file"), path: z.string().min(1).max(4096) }),
]);

export const renderedFilePreviewTool = defineAgentTool({
  name: "show_rendered_file",
  title: "Show original document or workbook preview",
  description:
    "Show an actual PDF/Word/Excel file inside Paseo's existing Files sidebar, not a text reconstruction. Separate preview from downloadable original. Always set the known sourceUrl for Google-native files; do not omit it to bypass original-format validation. For Google Docs PDF preview, export BOTH application/pdf and application/vnd.openxmlformats-officedocument.wordprocessingml.document from the SAME known file; pass PDF as source/format pdf and DOCX as original {format:docx,source}. Google Slides uses PDF preview plus original PPTX (application/vnd.openxmlformats-officedocument.presentationml.presentation). A Google PDF preview without the appropriate editable original is rejected. Sheets XLSX preview already retains the actual XLSX original. Never rename PDF bytes to Office extensions. Original references are cached byte-for-byte; refresh both exports if the source changes. For Google Sheets, export application/vnd.openxmlformats-officedocument.spreadsheetml.sheet and pass format xlsx to retain sheet tabs and cached cell formatting. Word docx and Excel xlsx render through macOS Quick Look; unsupported hosts fail explicitly. Local source paths must be files within this agent workspace. Export URLs must be actual returned oaiusercontent file references; never invent a URL, use a Google webpage, or pass OAuth credentials. The signed URL is transient and is not saved in the artifact. For a live preview of a local workspace XLSX, set previewMode to live. It cites the saved .xlsx directly and refreshes that file in the Files dock on saves. Use for Excel files the agent is still editing, not for Google exports. Cached previews are read-only, not live Google editing; refresh by exporting and calling again. Renderer differences and missing assets are disclosed. Return the exact citation on its own line.",
  input: z.object({
    title: z.string().trim().min(1).max(256),
    sourceUrl: z.string().max(2048).nullable().default(null),
    format: z.enum(["pdf", "docx", "xlsx"]),
    previewMode: z.enum(["snapshot", "live"]).default("snapshot"),
    source: previewFileSourceSchema,
    original: z
      .object({ format: z.enum(["docx", "xlsx", "pptx"]), source: previewFileSourceSchema })
      .optional(),
  }),
  async execute(input, { agent, signal }) {
    if (input.previewMode === "live") {
      if (
        input.format !== "xlsx" ||
        input.source.kind !== "workspace-file" ||
        input.sourceUrl !== null ||
        input.original
      ) {
        throw Error("Live preview requires an original local workspace XLSX");
      }
      const workbook = await resolveLiveWorkspaceWorkbook(agent.cwd, input.source.path);
      const citation = `:codex-file-citation{path=${JSON.stringify(workbook)} title=${JSON.stringify(input.title)} purpose="output"}`;
      return {
        text: citation,
        structuredContent: {
          path: workbook,
          title: input.title,
          citation,
          kind: "live-workbook-preview",
        },
      };
    }
    const artifact = await publishPreview({
      ...input,
      cwd: agent.cwd,
      outputDirectory: await taskDirectory(agent),
      signal,
    });
    const citation = `:codex-file-citation{path=${JSON.stringify(artifact.path)} title=${JSON.stringify(artifact.title)} purpose="output"}`;
    return {
      text: citation,
      structuredContent: { ...artifact, citation, kind: "rendered-file-preview" },
    };
  },
});

async function taskDirectory(agent: { cwd: string; workspaceId: string | null }) {
  if (!agent.workspaceId) throw Error("Task output requires a workspace identity");
  return prepareTaskArtifactDirectory({ cwd: agent.cwd, workspaceId: agent.workspaceId });
}

function createTaskArtifactsTool(scratch: TurnScratch) {
  return defineAgentTool({
    name: "prepare_task_artifacts",
    title: "Prepare session-owned task output directory",
    description:
      "Before writing generated reports, patches, screenshots or test logs, obtain this session group's owned output directory. Save disposable task outputs only beneath the returned directory, not a shared root artifacts folder or another session's output. All model segments in this workspace share ownership. Permanent session-group/project removal deletes these generated outputs; archive preserves them. Keep authoritative source code and user documents in their proper project, not this disposable directory. Set lifetime to turn for reproducible temporary downloads, test renders and intermediates only. That private directory is automatically removed after this turn succeeds. Finish all writers first. Never place originals, final outputs, citations, background jobs or resumable work there.",
    input: z.object({ lifetime: z.enum(["session", "turn"]).optional() }).strict(),
    async execute(input, { agent }) {
      if (input.lifetime === "turn") {
        const directory = await scratch.prepare(agent);
        return {
          text: "Temporary directory removed on successful turn completion: " + directory,
          structuredContent: {
            directory,
            workspaceId: agent.workspaceId,
            cleanup: "successful-turn",
          },
        };
      }
      const directory = await taskDirectory(agent);
      return {
        text: `Session-owned generated output directory: ${directory}`,
        structuredContent: {
          directory,
          workspaceId: agent.workspaceId,
          cleanup: "permanent-session-group-removal",
        },
      };
    },
  });
}
export const taskArtifactsTool = createTaskArtifactsTool(new TurnScratch());
export default function contribute(server: PluginServerContext) {
  registerOfficeStudioHandlers(server);
  server.handle(liveWorkbookPreviewRpc, (bytes) => renderLiveWorkbook(bytes));
  const scratch = new TurnScratch();
  const tool = createTaskArtifactsTool(scratch);
  const start = server.addHook("agent.turn.before", async ({ agent, turnId }) =>
    scratch.begin(agent, turnId),
  );
  const finish = server.addHook("agent.turn.after", ({ agent, turnId, outcome }) =>
    scratch.end(agent, turnId, outcome.kind === "completed"),
  );
  const close = server.addHook("agent.close.after", async ({ agent }) => scratch.forget(agent));
  const remove = server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose !== "interactive") return;
    return {
      ...request,
      tools: [
        ...request.tools,
        tool,
        documentPreviewTool,
        renderedFilePreviewTool,
        ...officeStudioTools,
      ],
    };
  });
  return () => {
    remove();
    start();
    finish();
    close();
  };
}
