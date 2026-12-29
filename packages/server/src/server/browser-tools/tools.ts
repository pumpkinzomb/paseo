import { browserRoute, chromeSiteRoot } from "@getpaseo/protocol/browser-automation/routing";
import { randomUUID } from "node:crypto";
import { readPublicPage } from "./public-page.js";
import { z } from "zod";
import {
  isAgentBrowserId,
  BrowserAutomationBackResultSchema,
  BrowserAutomationBrowserIdSchema,
  BrowserAutomationClickResultSchema,
  BrowserAutomationCloseTabResultSchema,
  BrowserAutomationDialogEventSchema,
  BrowserAutomationDragResultSchema,
  BrowserAutomationEvaluateResultSchema,
  BrowserAutomationFillResultSchema,
  BrowserAutomationForwardResultSchema,
  BrowserAutomationHoverResultSchema,
  BrowserAutomationKeypressResultSchema,
  BrowserAutomationLogsResultSchema,
  BrowserAutomationNavigateResultSchema,
  BrowserAutomationReloadResultSchema,
  BrowserAutomationResizeResultSchema,
  BrowserAutomationScreenshotResultSchema,
  BrowserAutomationScrollResultSchema,
  BrowserAutomationSelectResultSchema,
  BrowserAutomationSnapshotResultSchema,
  BrowserAutomationTypeResultSchema,
  BrowserAutomationUploadResultSchema,
  BrowserAutomationWaitResultSchema,
  type BrowserAutomationCommandName,
} from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type { BrowserToolsBroker, BrowserToolsExecuteInput } from "./broker.js";
import {
  BrowserHostTargetSchema,
  BrowserToolsErrorSchema,
  BrowserToolsListTabsResultSchema,
  BrowserToolsNewTabResultSchema,
  type BrowserHostTarget,
  type BrowserToolsResponsePayload,
  type BrowserToolsResult,
} from "./errors.js";
import type { BuiltInToolName } from "../agent/tools/tool-metadata.js";
import type {
  PaseoToolConfig,
  PaseoToolExecutionContext,
  PaseoToolResult,
} from "../agent/tools/types.js";

interface CallerAgentContext {
  id: string;
  cwd: string;
  workspaceId?: string;
}

export interface RegisterBrowserToolsOptions {
  registerTool: (
    name: BuiltInToolName,
    config: PaseoToolConfig,
    handler: (
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Tool inputs are validated by the catalog before execution.
      input: any,
      context: PaseoToolExecutionContext,
    ) => Promise<PaseoToolResult>,
  ) => void;
  broker: Pick<BrowserToolsBroker, "execute" | "listBrowserHosts">;
  callerAgentId?: string;
  preferAgentBrowser?: boolean;
  resolveCallerAgent: () => CallerAgentContext | null;
}

const HTTP_URL_ONLY_MESSAGE = "URL must use http/https only";
const WORKSPACE_CONTEXT_MESSAGE =
  "This browser tool needs a workspace. Start the agent from a Paseo workspace before calling browser_new_tab or browser_list_tabs.";
const URL_WHITESPACE_PATTERN = /\s/;
const NON_HTTP_EXPLICIT_SCHEME_PATTERN = /^(?!https?:\/\/)[a-z][a-z0-9+.-]*:\/\//i;

// browserToolStructuredResult strips base64 pixels from structuredContent and emits them as an image content block.
const BrowserToolsScreenshotResultSchema = BrowserAutomationScreenshotResultSchema.omit({
  dataBase64: true,
}).strict();

type BrowserToolStructuredResult<C extends BrowserAutomationCommandName> = C extends "screenshot"
  ? Omit<Extract<BrowserToolsResult, { command: "screenshot" }>, "dataBase64">
  : Extract<BrowserToolsResult, { command: C }>;

const BROWSER_TOOL_RESULT_SCHEMAS = {
  list_tabs: BrowserToolsListTabsResultSchema,
  new_tab: BrowserToolsNewTabResultSchema,
  snapshot: BrowserAutomationSnapshotResultSchema,
  click: BrowserAutomationClickResultSchema,
  fill: BrowserAutomationFillResultSchema,
  wait: BrowserAutomationWaitResultSchema,
  type: BrowserAutomationTypeResultSchema,
  keypress: BrowserAutomationKeypressResultSchema,
  navigate: BrowserAutomationNavigateResultSchema,
  back: BrowserAutomationBackResultSchema,
  forward: BrowserAutomationForwardResultSchema,
  reload: BrowserAutomationReloadResultSchema,
  screenshot: BrowserToolsScreenshotResultSchema,
  upload: BrowserAutomationUploadResultSchema,
  select: BrowserAutomationSelectResultSchema,
  hover: BrowserAutomationHoverResultSchema,
  drag: BrowserAutomationDragResultSchema,
  logs: BrowserAutomationLogsResultSchema,
  evaluate: BrowserAutomationEvaluateResultSchema,
  scroll: BrowserAutomationScrollResultSchema,
  resize: BrowserAutomationResizeResultSchema,
  close_tab: BrowserAutomationCloseTabResultSchema,
} satisfies {
  [C in BrowserAutomationCommandName]: z.ZodType<BrowserToolStructuredResult<C>>;
};

const BrowserToolContextSchema = z.object({
  agentId: z.string().optional(),
  cwd: z.string().optional(),
  workspaceId: z.string().optional(),
  browserId: z.string().optional(),
});

const BrowserToolFailureOutputSchema = z.object({
  ok: z.literal(false),
  error: BrowserToolsErrorSchema,
  dialogs: z.array(BrowserAutomationDialogEventSchema).optional(),
  context: BrowserToolContextSchema,
});

const BrowserScreenshotImageBlockSchema = z.object({
  type: z.literal("image"),
  data: z.string().min(1),
  mimeType: z.literal("image/png"),
});

function createBrowserToolOutputSchema<C extends BrowserAutomationCommandName>(
  command: C,
  extraOkFields?: z.ZodRawShape,
) {
  return z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      result: BROWSER_TOOL_RESULT_SCHEMAS[command],
      dialogs: z.array(BrowserAutomationDialogEventSchema).optional(),
      context: BrowserToolContextSchema,
      ...extraOkFields,
    }),
    BrowserToolFailureOutputSchema,
  ]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findInlineImageBlock(
  content: ReadonlyArray<PaseoToolResult["content"][number]>,
): z.output<typeof BrowserScreenshotImageBlockSchema> | null {
  for (const block of content) {
    const parsed = BrowserScreenshotImageBlockSchema.safeParse(block);
    if (parsed.success) {
      return parsed.data;
    }
  }
  return null;
}

function projectBrowserScreenshotStructuredContent(input: {
  readonly content: ReadonlyArray<PaseoToolResult["content"][number]>;
  readonly structuredContent: unknown;
}): unknown {
  if (!isRecord(input.structuredContent) || input.structuredContent.ok !== true) {
    return input.structuredContent;
  }
  const image = findInlineImageBlock(input.content);
  if (!image) {
    return input.structuredContent;
  }
  return {
    ...input.structuredContent,
    image,
  };
}

const PublicPageSchema = z.object({
  readId: z.string(),
  engine: z.enum(["obscura", "chromium"]),
  text: z.string(),
  truncated: z.boolean(),
});
const ReadPageSchema = z.union([
  BrowserToolFailureOutputSchema,
  PublicPageSchema,
  z.object({ readId: z.string(), shownBeside: z.boolean() }),
]);
const NewTabSchema = z.union([
  createBrowserToolOutputSchema("new_tab"),
  PublicPageSchema,
  z.object({ ok: z.literal(false) }).strict(),
]);

function browserHttpUrlInput({ allowPreview = false } = {}) {
  return z
    .string()
    .trim()
    .transform((value, context) => {
      // Older provider sessions may still submit a preview through the url field.
      if (allowPreview && value.startsWith("@") && value.length <= 2048) return value;
      const normalized = normalizeHttpUrlInput(value);
      if (!normalized) {
        context.addIssue({
          code: "custom",
          message: HTTP_URL_ONLY_MESSAGE,
        });
        return z.NEVER;
      }
      return normalized;
    });
}
const BrowserHttpUrlInputSchema = browserHttpUrlInput();
const BrowserNewTabUrlInputSchema = browserHttpUrlInput({ allowPreview: true });
const BrowserRefInputSchema = z.string().regex(/^@e\d+$/);
const BrowserClickButtonInputSchema = z.enum(["left", "right", "middle"]);
const BrowserClickModifierInputSchema = z.enum(["Alt", "Control", "Meta", "Shift"]);
const BrowserWaitInputSchema = z
  .object({
    text: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
    timeoutMs: z.number().int().positive().max(30_000).optional(),
    browserId: BrowserAutomationBrowserIdSchema,
  })
  .refine((input) => Number(Boolean(input.text)) + Number(Boolean(input.url)) === 1, {
    message: "browser_wait requires exactly one of text or url",
  });

const BrowserProfileInput = z
  .enum(["agent", "shared"])
  .optional()
  .describe(
    "agent is this agent's separate browser for independent work. shared is the existing workspace browser with its existing tabs and login. Agent tabs open in the background by default. Select shared only for a requested visible page or shared login.",
  );

function selectPurpose({
  purpose,
  profile,
  previewAddress,
  url,
  browserHostId,
}: {
  purpose?: Parameters<typeof browserRoute>[0];
  profile?: "agent" | "shared" | "chrome";
  previewAddress?: string;
  url?: string;
  browserHostId?: string;
}) {
  if (!purpose) return profile;
  const preview = previewAddress || url?.startsWith("@");
  if (
    profile ||
    (preview && purpose !== "together") ||
    (purpose === "research" && (!url || browserHostId))
  )
    return "invalid";
  return preview ? "shared" : browserRoute(purpose, url);
}

async function openExternalChrome(
  options: RegisterBrowserToolsOptions,
  url?: string,
  browserHostId?: string,
  previewAddress?: string,
): Promise<PaseoToolResult> {
  const site = chromeSiteRoot(url);
  if (previewAddress || !site) {
    return {
      content: [
        {
          type: "text",
          text: "Use the original public HTTPS site for Chrome, without credentials, authentication redirects, preview addresses or custom ports.",
        },
      ],
      structuredContent: { ok: false },
    };
  }
  return executeWorkspaceBrowserTool(options, {
    ...(browserHostId ? { browserHostId } : {}),
    profile: "shared",
    command: { command: "new_tab", args: { chromeSite: site } },
  });
}
// Only retain a bounded number of public extracts. Never persist navigation state.
const readings = new Map<
  string,
  {
    agentId: string;
    workspaceId: string;
    sourceUrl: string;
    reading: {
      id: string;
      origin: string;
      engine: "obscura" | "chromium";
      text: string;
      truncated: boolean;
    };
  }
>();
export function registerBrowserTools(options: RegisterBrowserToolsOptions): void {
  options.registerTool(
    "browser_list_hosts",
    {
      outputSchema: { browserHosts: z.array(BrowserHostTargetSchema) },
      title: "List browser hosts",
      description:
        "List connected Paseo browser hosts, including hosts with no tabs. Use a browserHostId from this list to choose where browser_new_tab opens.",
      inputSchema: {},
    },
    async () => {
      const browserHosts = options.broker.listBrowserHosts();
      const text =
        browserHosts.length > 0
          ? ["Connected browser hosts", ...browserHosts.map(formatBrowserHost)].join("\n")
          : "No browser hosts are connected.";
      return { content: [{ type: "text", text }], structuredContent: { browserHosts } };
    },
  );

  options.registerTool(
    "browser_list_tabs",
    {
      outputSchema: createBrowserToolOutputSchema("list_tabs", {
        unavailableProfile: z.enum(["shared", "agent"]).optional(),
      }),
      title: "List browser tabs",
      description:
        "List this agent's tabs and shared workspace tabs together by default. Use shownBeside=true to identify the selected right-panel tab. Profile and active do not indicate position. Reuse the matching browserId after a refresh before opening a duplicate. Browser IDs route subsequent commands automatically. For Chrome check chromeStatus first. Use browser_snapshot when connected, browser_screenshot for view_only, wait for approval when awaiting_tab, and recheck paused or disconnected shares before proceeding. For other tabs use browser_snapshot first.",
      inputSchema: {
        profile: BrowserProfileInput.describe(
          "Optional filter: agent for your own tabs, shared for workspace tabs. Omit to search both.",
        ),
      },
    },
    async ({ profile } = {}) => {
      if (!profile && options.preferAgentBrowser && options.callerAgentId) {
        return listWorkspaceBrowserTabs(options);
      }
      return executeWorkspaceBrowserTool(options, {
        profile,
        command: { command: "list_tabs", args: {} },
      });
    },
  );

  async function readPage(
    { url, readId, showBeside }: { url?: string; readId?: string; showBeside?: boolean },
    execution: PaseoToolExecutionContext,
  ): Promise<PaseoToolResult> {
    const context = resolveBrowserToolContext(options);
    const { agentId, workspaceId } = context;
    if (!options.preferAgentBrowser || !agentId || !workspaceId)
      return {
        isError: true,
        content: [{ type: "text", text: "A bound workspace agent is required." }],
      };
    if (readId) {
      const saved = readings.get(readId);
      if (
        url ||
        !showBeside ||
        !saved ||
        saved.workspaceId !== workspaceId ||
        saved.agentId !== agentId
      )
        return {
          isError: true,
          content: [{ type: "text", text: "This reading is unavailable. No page was reopened." }],
        };
      const payload = await options.broker.execute({
        ...context,
        agentBrowserIsolation: true,
        command: { command: "new_tab", args: { reading: saved.reading } },
      });
      if (!payload.ok) return browserToolResult({ payload, context });
      const shownBeside =
        payload.result.command === "new_tab" && payload.result.shownBeside === true;
      return {
        content: [
          {
            type: "text",
            text: shownBeside
              ? "Showing the original read-only text beside chat. No live page was opened."
              : "Reading not visible.",
          },
        ],
        structuredContent: { readId, shownBeside },
      };
    }
    if (!url || showBeside)
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Use url to read in the background, or readId and showBeside to reveal an earlier extract.",
          },
        ],
      };
    try {
      const page = await readPublicPage(url, {
        agentId,
        workspaceId,
        cwd: context.cwd,
        signal: execution.signal,
        broker: options.broker,
      });
      const id = randomUUID();
      const origin = new URL(url).origin + "/";
      const engine = page.engine === "obscura" ? "obscura" : "chromium";
      readings.set(id, {
        agentId,
        workspaceId,
        sourceUrl: url,
        reading: { ...page, engine, id, origin },
      });
      if (readings.size > 64) readings.delete(readings.keys().next().value!);
      const output = { ...page, readId: id };
      return {
        content: [{ type: "text", text: JSON.stringify(output) }],
        structuredContent: output,
      };
    } catch {
      execution.signal?.throwIfAborted();
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Public page unavailable. Check the public URL or try another source. Do not open a visible browser.",
          },
        ],
      };
    }
  }

  options.registerTool(
    "browser_read_page",
    {
      outputSchema: ReadPageSchema,
      title: "Read public page",
      description:
        "Preferred for one-off public HTTP(S) research. Returns untrusted page text without a visible window. No credentials, local sites, login or shared tabs. To show an existing extract only when requested, omit url and pass readId plus showBeside=true. For interactions or screenshots pass this readId to browser_new_tab with purpose interactive. This loads the original URL afresh in hidden Chromium.",
      inputSchema: {
        url: BrowserHttpUrlInputSchema.optional(),
        readId: z.string().uuid().optional(),
        showBeside: z.boolean().optional(),
      },
    },
    readPage,
  );

  function continueReading(
    readId: string,
    interactiveOnly: boolean,
    execution: PaseoToolExecutionContext,
  ): Promise<PaseoToolResult> | PaseoToolResult {
    const saved = readings.get(readId);
    const caller = resolveBrowserToolContext(options);
    if (
      !options.preferAgentBrowser ||
      !saved ||
      caller.agentId !== saved.agentId ||
      caller.workspaceId !== saved.workspaceId ||
      !interactiveOnly
    )
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Use your own current readId with purpose interactive only. No browser opened.",
          },
        ],
      };
    execution.signal?.throwIfAborted();
    return executeWorkspaceBrowserTool(options, {
      profile: "agent",
      command: { command: "new_tab", args: { url: saved.sourceUrl } },
    });
  }
  options.registerTool(
    "browser_new_tab",
    {
      outputSchema: NewTabSchema,
      title: "Create browser tab",
      description:
        "Open an isolated background tab by default for agent checks, tests and screenshots. For remote localhost, open the URL directly from the service workspace (SOCKS routes to that host). A SOCKS failure is a routing error, not proof of isolation. For an authenticated view reuse the matching authorized shared browserId via browser_list_tabs and browser_screenshot without reloading; never copy credentials. When asked to show ongoing work, reveal the exact existing browserId with browser_snapshot showBeside=true. For NEW user-requested browsing beside chat use purpose together. It opens a new Chrome site tab and a pairing tab for public HTTPS. Use profile shared only for an explicit embedded preview. For one-off public text use purpose research (no live tab). For an explicit external browser or Chrome request (외부 브라우저, 크롬), reuse the matching connected Chrome browserId or use profile chrome with the original HTTPS site. This opens a new site tab in Chrome plus its pairing tab. Only chromeStatus=connected supports DOM snapshots. For view_only use browser_screenshot. Let the user handle login, passkeys or repeated verification in Chrome and select the site with the extension. Never silently switch browsers. Choose a browserHostId when multiple browser hosts can open tabs. When the user asks to see another connected host’s page beside this conversation, supply previewAddress instead of url. This opens a tab in the current conversation’s workspace; it does not move or share another Lead’s tab. Use the returned browserId for tab commands.",
      inputSchema: {
        readId: z
          .string()
          .uuid()
          .optional()
          .describe(
            "Continue an earlier public text read in hidden interactive Chromium. Pass only readId and purpose interactive. Returns a new live browserId, not the old text snapshot.",
          ),
        purpose: z
          .enum(["research", "interactive", "together"])
          .optional()
          .describe(
            "research returns public text only. interactive opens a hidden live tab (default). together starts a requested right-panel session with Chrome for public HTTPS sites and embedded Chromium for local previews. Omit profile when using purpose.",
          ),
        profile: z
          .enum(["agent", "shared", "chrome"])
          .optional()
          .describe(
            "agent: hidden checks (default), shared: right panel, chrome: explicitly requested external Google Chrome connection on the selected desktop.",
          ),
        url: BrowserNewTabUrlInputSchema.optional().describe(
          "An HTTP(S) URL, or @host:port to show a linked host beside this conversation. Prefer previewAddress when available.",
        ),
        previewAddress: z
          .string()
          .trim()
          .startsWith("@")
          .max(2048)
          .optional()
          .describe(
            "Open this preview next to the current conversation, e.g. @registered-host-id:3170 or @Mac mini http://localhost:3170/. Use the registered host label or ID, not an SSH alias. The @ selector is the registered network host, not the desktop that displays the tab. Only use when the user asks to open the preview, not merely because a Lead reported a URL.",
          ),
        browserHostId: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Destination ID from browser_list_hosts."),
      },
    },
    async ({ url, browserHostId, profile, previewAddress, purpose, readId }, execution) => {
      if (readId)
        return continueReading(
          readId,
          purpose === "interactive" &&
            [url, profile, previewAddress, browserHostId].every((value) => value === undefined),
          execution,
        );
      const selected = selectPurpose({ purpose, profile, previewAddress, url, browserHostId });
      if (selected === "invalid")
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Choose one purpose without profile. Research requires a public URL only. Host previews require together.",
            },
          ],
        };
      if (selected === "public-read") return readPage({ url }, execution);
      profile = selected;
      if (profile === "chrome") {
        return openExternalChrome(options, url, browserHostId, previewAddress);
      }
      const legacyPreview = url?.startsWith("@") ? url : undefined;
      const preview = previewAddress ?? legacyPreview;
      if ((previewAddress && url) || (preview && profile === "agent")) {
        return {
          content: [
            {
              type: "text",
              text: "previewAddress opens beside this conversation. Do not combine it with url or the isolated agent profile.",
            },
          ],
          structuredContent: { ok: false },
        };
      }
      const args = url ? { url } : {};
      return executeWorkspaceBrowserTool(options, {
        ...(browserHostId ? { browserHostId } : {}),
        // Legacy or reconnecting agents may list shared tabs, but missing
        // isolation must never turn a new background check into a visible tab.
        profile: preview ? "shared" : (profile ?? (options.callerAgentId ? "agent" : undefined)),
        command: {
          command: "new_tab",
          args: preview ? { previewAddress: preview } : args,
        },
      });
    },
  );

  options.registerTool(
    "browser_snapshot",
    {
      outputSchema: createBrowserToolOutputSchema("snapshot"),
      title: "Snapshot browser page",
      description:
        "Read page content or status first with this structured snapshot (visible text, headings, and controls). For the page beside this conversation, pass browserId='beside' directly without listing tabs. This read-only shortcut returns the actual browserId for subsequent tools. Otherwise use the selected browserId from browser_new_tab or browser_list_tabs. For Chrome, use browser_list_tabs to check connection status; view-only sharing supports viewport screenshots only. For other tabs, if the page is blank or expected content is missing, use browser_logs or browser_wait on that same tab, then take a fresh snapshot. Refs expire when the page changes; a text-only page may have no refs.",
      inputSchema: {
        browserId: z.union([BrowserAutomationBrowserIdSchema, z.literal("beside")], {
          error: "browserId must be a real id returned by browser_new_tab or browser_list_tabs",
        }),
        showBeside: z
          .boolean()
          .optional()
          .describe(
            "Only when asked to show work, reveal your existing agent tab or a shared tab on the right by exact ID without reloading or changing its profile. Omit for ordinary reads.",
          ),
      },
    },
    async ({ browserId, showBeside }) => {
      if (browserId === "beside") return snapshotBeside(options);
      return executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "snapshot",
          args: { browserId, ...(showBeside ? { showBeside: true } : {}) },
        },
      });
    },
  );

  options.registerTool(
    "browser_click",
    {
      outputSchema: createBrowserToolOutputSchema("click"),
      title: "Click browser element",
      description:
        "Click an element in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
      inputSchema: {
        ref: BrowserRefInputSchema,
        browserId: BrowserAutomationBrowserIdSchema,
        button: BrowserClickButtonInputSchema.optional(),
        doubleClick: z.boolean().optional(),
        modifiers: z.array(BrowserClickModifierInputSchema).optional(),
      },
    },
    async ({ ref, browserId, button, doubleClick, modifiers }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "click",
          args: {
            browserId,
            ref,
            button: button ?? "left",
            doubleClick: doubleClick ?? false,
            modifiers: modifiers ?? [],
          },
        },
      }),
  );

  options.registerTool(
    "browser_fill",
    {
      outputSchema: createBrowserToolOutputSchema("fill"),
      title: "Fill browser element",
      description:
        "Fill an input-like element in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
      inputSchema: {
        ref: BrowserRefInputSchema,
        value: z.string(),
        browserId: BrowserAutomationBrowserIdSchema,
      },
    },
    async ({ ref, value, browserId }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "fill",
          args: {
            browserId,
            ref,
            value,
          },
        },
      }),
  );

  options.registerTool(
    "browser_wait",
    {
      outputSchema: createBrowserToolOutputSchema("wait"),
      title: "Wait for browser condition",
      description:
        "Wait on the same browserId for one expected visible text or URL fragment (5s by default). To confirm rendered status, prefer the expected heading or text; after the wait, take a fresh browser_snapshot. A matching URL is not proof that content rendered.",
      inputSchema: BrowserWaitInputSchema,
    },
    async ({ text, url, timeoutMs, browserId }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        ...(timeoutMs ? { timeoutMs: timeoutMs + 1_000 } : {}),
        command: {
          command: "wait",
          args: {
            browserId,
            ...(text ? { text } : {}),
            ...(url ? { url } : {}),
            ...(timeoutMs ? { timeoutMs } : {}),
          },
        },
      }),
  );

  options.registerTool(
    "browser_type",
    {
      outputSchema: createBrowserToolOutputSchema("type"),
      title: "Type into browser",
      description:
        "Type text into an element, or into the focused element when ref is omitted. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
      inputSchema: {
        text: z.string(),
        ref: BrowserRefInputSchema.optional(),
        browserId: BrowserAutomationBrowserIdSchema,
      },
    },
    async ({ text, ref, browserId }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "type",
          args: {
            browserId,
            ...(ref ? { ref } : {}),
            text,
          },
        },
      }),
  );

  options.registerTool(
    "browser_keypress",
    {
      outputSchema: createBrowserToolOutputSchema("keypress"),
      title: "Press browser key",
      description:
        "Dispatch a keypress to an element, or to the focused element when ref is omitted. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
      inputSchema: {
        key: z.string().min(1),
        ref: BrowserRefInputSchema.optional(),
        browserId: BrowserAutomationBrowserIdSchema,
      },
    },
    async ({ key, ref, browserId }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "keypress",
          args: {
            browserId,
            ...(ref ? { ref } : {}),
            key,
          },
        },
      }),
  );

  options.registerTool(
    "browser_navigate",
    {
      outputSchema: createBrowserToolOutputSchema("navigate"),
      title: "Navigate browser",
      description:
        "Navigate a Paseo browser tab to an http(s) URL. The tab keeps its existing host and network profile. For localhost on a remote workspace, use browser_new_tab with the localhost URL from that workspace instead of navigating an existing public tab.",
      inputSchema: { url: BrowserHttpUrlInputSchema, browserId: BrowserAutomationBrowserIdSchema },
    },
    async ({ url, browserId }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "navigate",
          args: {
            browserId,
            url,
          },
        },
      }),
  );

  for (const toolConfig of [
    {
      name: "browser_back",
      command: "back",
      title: "Browser back",
      description:
        "Go back in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs.",
    },
    {
      name: "browser_forward",
      command: "forward",
      title: "Browser forward",
      description:
        "Go forward in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs.",
    },
    {
      name: "browser_reload",
      command: "reload",
      title: "Browser reload",
      description:
        "Reload a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs. To verify content or status after the reload, take a fresh browser_snapshot on the same tab.",
    },
  ] as const) {
    options.registerTool(
      toolConfig.name,
      {
        title: toolConfig.title,
        outputSchema: createBrowserToolOutputSchema(toolConfig.command),
        description: toolConfig.description,
        inputSchema: { browserId: BrowserAutomationBrowserIdSchema },
      },
      async ({ browserId }) =>
        executeWorkspaceBrowserTool(options, {
          browserId,
          command: {
            command: toolConfig.command,
            args: {
              browserId,
            },
          },
        }),
    );
  }

  options.registerTool(
    "browser_screenshot",
    {
      outputSchema: createBrowserToolOutputSchema("screenshot"),
      inlineImageOutput: {
        outputSchema: createBrowserToolOutputSchema("screenshot", {
          image: BrowserScreenshotImageBlockSchema,
        }),
        projectStructuredContent: projectBrowserScreenshotStructuredContent,
      },
      title: "Capture browser screenshot",
      description:
        "Capture a PNG when the task requires visual evidence, such as charts, canvas, or layout, or explicitly requests a screenshot. For page text or status, use browser_snapshot first. If a status page is blank, check the same tab with browser_logs or a bounded browser_wait rather than repeating screenshots. Set fullPage to capture the full tab.",
      inputSchema: {
        browserId: BrowserAutomationBrowserIdSchema,
        fullPage: z.boolean().default(false),
      },
    },
    async ({ browserId, fullPage }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "screenshot",
          args: {
            browserId,
            fullPage: fullPage ?? false,
          },
        },
      }),
  );

  options.registerTool(
    "browser_upload",
    {
      outputSchema: createBrowserToolOutputSchema("upload"),
      title: "Upload files in browser",
      description:
        "Set workspace files on a file input in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
      inputSchema: {
        ref: BrowserRefInputSchema,
        filePaths: z.array(z.string().min(1)).min(1),
        browserId: BrowserAutomationBrowserIdSchema,
      },
    },
    async ({ ref, filePaths, browserId }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "upload",
          args: {
            browserId,
            ref,
            filePaths,
          },
        },
      }),
  );

  for (const toolConfig of [
    {
      name: "browser_hover",
      command: "hover",
      title: "Hover browser element",
      description:
        "Hover an element in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
    },
  ] as const) {
    options.registerTool(
      toolConfig.name,
      {
        title: toolConfig.title,
        outputSchema: createBrowserToolOutputSchema(toolConfig.command),
        description: toolConfig.description,
        inputSchema: { ref: BrowserRefInputSchema, browserId: BrowserAutomationBrowserIdSchema },
      },
      async ({ ref, browserId }) =>
        executeWorkspaceBrowserTool(options, {
          browserId,
          command: {
            command: toolConfig.command,
            args: {
              browserId,
              ref,
            },
          },
        }),
    );
  }

  options.registerTool(
    "browser_select",
    {
      outputSchema: createBrowserToolOutputSchema("select"),
      title: "Select browser option",
      description:
        "Set a select element in a Paseo browser tab to a value. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
      inputSchema: {
        ref: BrowserRefInputSchema,
        value: z.string(),
        browserId: BrowserAutomationBrowserIdSchema,
      },
    },
    async ({ ref, value, browserId }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "select",
          args: {
            browserId,
            ref,
            value,
          },
        },
      }),
  );

  options.registerTool(
    "browser_drag",
    {
      outputSchema: createBrowserToolOutputSchema("drag"),
      title: "Drag browser element",
      description:
        "Drag one element onto another in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
      inputSchema: {
        sourceRef: BrowserRefInputSchema,
        targetRef: BrowserRefInputSchema,
        browserId: BrowserAutomationBrowserIdSchema,
      },
    },
    async ({ sourceRef, targetRef, browserId }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "drag",
          args: {
            browserId,
            sourceRef,
            targetRef,
          },
        },
      }),
  );

  options.registerTool(
    "browser_logs",
    {
      outputSchema: createBrowserToolOutputSchema("logs"),
      title: "Read browser logs",
      description:
        "Diagnose blank or failed loads using recent console messages and network entries for the same browserId (50 entries by default). A successful HTTP response does not verify visible page content; after recovery, take a fresh browser_snapshot.",
      inputSchema: {
        maxEntries: z.number().int().positive().max(200).optional(),
        browserId: BrowserAutomationBrowserIdSchema,
      },
    },
    async ({ maxEntries, browserId }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "logs",
          args: {
            browserId,
            maxEntries: maxEntries ?? 50,
          },
        },
      }),
  );

  options.registerTool(
    "browser_evaluate",
    {
      outputSchema: createBrowserToolOutputSchema("evaluate"),
      title: "Evaluate browser JavaScript",
      description:
        "Evaluate a JavaScript function in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; when ref is provided, refs come from the latest browser_snapshot and the resolved element is passed as the first argument.",
      inputSchema: {
        function: z.string().min(1),
        ref: BrowserRefInputSchema.optional(),
        browserId: BrowserAutomationBrowserIdSchema,
      },
    },
    async ({ function: functionSource, ref, browserId }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "evaluate",
          args: {
            browserId,
            function: functionSource,
            ...(ref ? { ref } : {}),
          },
        },
      }),
  );

  options.registerTool(
    "browser_scroll",
    {
      outputSchema: createBrowserToolOutputSchema("scroll"),
      title: "Scroll browser",
      description:
        "Scroll a Paseo browser tab by deltaX/deltaY CSS pixels. Use browserId from browser_new_tab or browser_list_tabs; optional ref comes from the latest browser_snapshot and centers the wheel input over that element.",
      inputSchema: {
        browserId: BrowserAutomationBrowserIdSchema,
        ref: BrowserRefInputSchema.optional(),
        deltaX: z.number(),
        deltaY: z.number(),
      },
    },
    async ({ browserId, ref, deltaX, deltaY }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "scroll",
          args: {
            browserId,
            ...(ref ? { ref } : {}),
            deltaX,
            deltaY,
          },
        },
      }),
  );

  options.registerTool(
    "browser_resize",
    {
      outputSchema: createBrowserToolOutputSchema("resize"),
      title: "Resize browser viewport",
      description:
        "Resize a Paseo browser tab's resident webview viewport. Use browserId from browser_new_tab or browser_list_tabs.",
      inputSchema: {
        browserId: BrowserAutomationBrowserIdSchema,
        width: z.number().int().positive(),
        height: z.number().int().positive(),
      },
    },
    async ({ browserId, width, height }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "resize",
          args: {
            browserId,
            width,
            height,
          },
        },
      }),
  );

  options.registerTool(
    "browser_close_tab",
    {
      outputSchema: createBrowserToolOutputSchema("close_tab"),
      title: "Close browser tab",
      description:
        "Close a Paseo browser tab, remove its resident webview, and unregister it from the browser automation host. Use browserId from browser_new_tab or browser_list_tabs.",
      inputSchema: {
        browserId: BrowserAutomationBrowserIdSchema,
      },
    },
    async ({ browserId }) =>
      executeWorkspaceBrowserTool(options, {
        browserId,
        command: {
          command: "close_tab",
          args: {
            browserId,
          },
        },
      }),
  );
}

// Resolve the visible tab and read it in one model call. Never open, reveal or guess a tab.
async function snapshotBeside(options: RegisterBrowserToolsOptions): Promise<PaseoToolResult> {
  const context = resolveBrowserToolContext(options);
  const missing = requireWorkspaceContext(context);
  if (missing) return missing;
  const request = { ...context, command: { command: "list_tabs", args: {} } } as const;
  const listed = await options.broker.execute(request);
  if (!listed.ok) return browserToolResult({ payload: listed, context });
  const visible =
    listed.result.command === "list_tabs"
      ? listed.result.tabs.filter(
          (tab) => tab.shownBeside === true && !isAgentBrowserId(tab.browserId),
        )
      : [];
  if (!visible.length && context.agentId) {
    const own = await options.broker.execute({ ...request, agentBrowserIsolation: true });
    if (!own.ok) return browserToolResult({ payload: own, context });
    if (own.result.command === "list_tabs") {
      visible.push(
        ...own.result.tabs.filter(
          (tab) => tab.shownBeside === true && isAgentBrowserId(tab.browserId),
        ),
      );
    }
  }
  const tab = visible[0];
  if (!tab || visible.length !== 1)
    return browserToolResult({
      context,
      payload: {
        requestId: "beside",
        ok: false,
        error: {
          code: "browser_tab_not_found",
          message:
            "No unique visible right-panel tab. Ask which page the user means. Do not open a duplicate.",
          retryable: false,
        },
      },
    });
  const { browserId } = tab;
  const payload = await options.broker.execute({
    ...context,
    ...(isAgentBrowserId(browserId) ? { agentBrowserIsolation: true } : {}),
    browserHostId: tab.browserHost.browserHostId,
    command: { command: "snapshot", args: { browserId } },
  });
  if (
    payload.ok &&
    (payload.result.command !== "snapshot" ||
      payload.result.browserId !== browserId ||
      payload.result.shownBeside !== true)
  ) {
    return browserToolResult({
      context,
      payload: {
        requestId: payload.requestId,
        ok: false,
        error: {
          code: "browser_tab_not_found",
          message: "The visible browser tab changed. Check again before acting.",
          retryable: true,
        },
      },
    });
  }
  return browserToolResult({ payload, context: { ...context, browserId } });
}

/** Discover both existing profiles through their normal, independently scoped routes. */
async function listWorkspaceBrowserTabs(
  options: RegisterBrowserToolsOptions,
): Promise<PaseoToolResult> {
  const context = resolveBrowserToolContext(options);
  const missing = requireWorkspaceContext(context);
  if (missing) return missing;
  const list = () => {
    const request = { ...context, command: { command: "list_tabs", args: {} } } as const;
    return Promise.all([
      options.broker.execute({ ...request, agentBrowserIsolation: true }),
      options.broker.execute(request),
    ]);
  };
  let results = await list();
  // A reattached webview can be absent while the desktop registers its new guest.
  // Only retry discovery, never navigation, clicks or tab creation.
  if (results.every((r) => r.ok && r.result.command === "list_tabs" && !r.result.tabs.length)) {
    await new Promise((resolve) => setTimeout(resolve, 350));
    results = await list();
  }
  const tabs = results.flatMap((r) =>
    r.ok && r.result.command === "list_tabs" ? r.result.tabs : [],
  );
  const failure = results.find((r) => !r.ok);
  if (failure && !tabs.length) return browserToolResult({ payload: failure, context });
  const dialogs = results.flatMap((r) => r.dialogs ?? []);
  const response = browserToolResult({
    context,
    payload: {
      ok: true,
      requestId: results[0].requestId,
      result: { command: "list_tabs", tabs },
      ...(dialogs.length ? { dialogs } : {}),
    },
  });
  if (failure) {
    const unavailableProfile = failure === results[0] ? "agent" : "shared";
    return {
      ...response,
      content: [
        ...response.content,
        {
          type: "text",
          text: `Partial list: ${unavailableProfile} tabs unavailable (${failure.error.code}). Retry before opening another tab.`,
        },
      ],
      structuredContent: {
        ...(typeof response.structuredContent === "object" ? response.structuredContent : {}),
        unavailableProfile,
      },
    };
  }
  return response;
}

async function executeWorkspaceBrowserTool(
  options: RegisterBrowserToolsOptions,
  input: {
    browserId?: string;
    browserHostId?: string;
    timeoutMs?: number;
    profile?: z.infer<typeof BrowserProfileInput>;
    command: BrowserToolsExecuteInput["command"];
  },
): Promise<PaseoToolResult> {
  const context = resolveBrowserToolContext(options);
  const missingWorkspace = requireWorkspaceContext(context);
  if (missingWorkspace) {
    return missingWorkspace;
  }
  const targetUsesAgentProfile = input.browserId
    ? isAgentBrowserId(input.browserId)
    : (input.profile ?? (options.preferAgentBrowser ? "agent" : "shared")) === "agent";
  const payload = await options.broker.execute({
    ...(context.agentId && targetUsesAgentProfile ? { agentBrowserIsolation: true } : {}),
    agentId: context.agentId,
    cwd: context.cwd,
    workspaceId: context.workspaceId,
    ...(input.browserHostId ? { browserHostId: input.browserHostId } : {}),
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    command: input.command,
  });
  return browserToolResult({
    payload,
    context: input.browserId ? { ...context, browserId: input.browserId } : context,
  });
}

function resolveBrowserToolContext(options: RegisterBrowserToolsOptions): {
  agentId?: string;
  cwd?: string;
  workspaceId?: string;
} {
  const callerAgent = options.resolveCallerAgent();
  return {
    ...(options.callerAgentId ? { agentId: options.callerAgentId } : {}),
    ...(callerAgent?.cwd ? { cwd: callerAgent.cwd } : {}),
    ...(callerAgent?.workspaceId ? { workspaceId: callerAgent.workspaceId } : {}),
  };
}

function normalizeHttpUrlInput(value: string): string | null {
  if (value.length === 0) {
    return null;
  }

  const explicitHttpUrl = /^https?:\/\//i.test(value);
  if (explicitHttpUrl) {
    return isValidHttpUrl(value) ? value : null;
  }

  if (URL_WHITESPACE_PATTERN.test(value) || NON_HTTP_EXPLICIT_SCHEME_PATTERN.test(value)) {
    return null;
  }

  const normalized = `http://${value}`;
  return isValidHttpUrl(normalized) ? normalized : null;
}

function isValidHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function requireWorkspaceContext(context: {
  agentId?: string;
  cwd?: string;
  workspaceId?: string;
}): PaseoToolResult | null {
  if (context.workspaceId) {
    return null;
  }

  return browserToolResult({
    payload: {
      requestId: "browser-tools-workspace-context",
      ok: false,
      error: {
        code: "browser_denied",
        message: WORKSPACE_CONTEXT_MESSAGE,
        retryable: false,
      },
    },
    context,
  });
}

function browserToolResult(params: {
  payload: BrowserToolsResponsePayload;
  context: { agentId?: string; cwd?: string; workspaceId?: string; browserId?: string };
}): PaseoToolResult {
  const { payload, context } = params;
  if (payload.ok) {
    return {
      content: browserToolSuccessContent(payload),
      structuredContent: {
        ok: true,
        result: browserToolStructuredResult(payload.result),
        ...(payload.dialogs ? { dialogs: payload.dialogs } : {}),
        context,
      },
    };
  }

  return {
    content: [
      {
        type: "text",
        text: appendDialogSummary(summarizeBrowserError(payload.error), payload.dialogs),
      },
    ],
    structuredContent: {
      ok: false,
      error: payload.error,
      ...(payload.dialogs ? { dialogs: payload.dialogs } : {}),
      context,
    },
  };
}

function browserToolStructuredResult(
  result: Extract<BrowserToolsResponsePayload, { ok: true }>["result"],
): Extract<BrowserToolsResponsePayload, { ok: true }>["result"] | Record<string, unknown> {
  if (result.command !== "screenshot") {
    return result;
  }

  const { dataBase64: _dataBase64, ...metadata } = result;
  return metadata;
}

function browserToolSuccessContent(
  payload: Extract<BrowserToolsResponsePayload, { ok: true }>,
): PaseoToolResult["content"] {
  const textContent = { type: "text" as const, text: summarizeBrowserSuccess(payload) };
  const imageContent = browserToolImageContent(payload.result);
  return imageContent ? [textContent, imageContent] : [textContent];
}

function browserToolImageContent(
  result: Extract<BrowserToolsResponsePayload, { ok: true }>["result"],
): PaseoToolResult["content"][number] | null {
  if (result.command !== "screenshot") {
    return null;
  }

  return {
    type: "image",
    data: result.dataBase64,
    mimeType: result.mimeType,
  };
}

function summarizeBrowserSuccess(
  payload: Extract<BrowserToolsResponsePayload, { ok: true }>,
): string {
  const withDialogs = (summary: string) => appendDialogSummary(summary, payload.dialogs);
  const controlSummary = summarizeBrowserControlSuccess(payload.result);
  if (controlSummary) {
    return withDialogs(controlSummary);
  }

  const refActionSummary = summarizeBrowserRefActionSuccess(payload.result);
  if (refActionSummary) {
    return withDialogs(refActionSummary);
  }

  const diagnosticsSummary = summarizeBrowserDiagnosticsSuccess(payload.result);
  if (diagnosticsSummary) {
    return withDialogs(diagnosticsSummary);
  }

  const keyboardSummary = summarizeBrowserKeyboardSuccess(payload.result);
  if (keyboardSummary) {
    return withDialogs(keyboardSummary);
  }

  const navigationSummary = summarizeBrowserNavigationSuccess(payload.result);
  if (navigationSummary) {
    return withDialogs(navigationSummary);
  }

  const mediaSummary = summarizeBrowserMediaSuccess(payload.result);
  if (mediaSummary) {
    return withDialogs(mediaSummary);
  }

  if (payload.result.command === "list_tabs") {
    const count = payload.result.tabs.length;
    if (count === 0) {
      return "No tabs are currently registered in the requested scope. If the page is reconnecting, retry browser_list_tabs before opening a new tab.";
    }
    const tabLines = payload.result.tabs.map((tab) => {
      const active = tab.isActive ? " active" : "";
      const position = (["panel", "selectedInPanel", "panelHidden", "shownBeside"] as const)
        .filter((key) => tab[key] !== undefined)
        .map((key) => " " + key + "=" + tab[key])
        .join("");
      return `- browserId=${tab.browserId}${active} profile=${isAgentBrowserId(tab.browserId) ? "agent" : "shared"}${position} title=${JSON.stringify(tab.title || "Untitled")}${tab.chromeStatus ? " chromeStatus=" + tab.chromeStatus : ""}${tab.url ? " url=" + tab.url : ""} host=${JSON.stringify(tab.browserHost.label)}`;
    });
    return withDialogs(
      [
        `Found ${count} Neko browser tab${count === 1 ? "" : "s"}. Use these browserId values for tab-scoped browser tools.`,
        ...tabLines,
      ].join("\n"),
    );
  }

  let placement = "";
  if ("shownBeside" in payload.result && payload.result.shownBeside !== undefined) {
    placement = payload.result.shownBeside
      ? " Right panel selected."
      : " Right panel not selected.";
  }
  if (payload.result.command === "new_tab") {
    if (payload.result.chromeStatus === "awaiting_tab")
      return withDialogs(
        `Chrome launch requested on ${payload.result.browserHost.label}. Site and pairing tabs requested. Awaiting approval for browserId=${payload.result.browserId}. Have the user finish sign-in or verification and select the site via the Neko extension. Check browser_list_tabs (shared) for chromeStatus=connected and snapshot this same ID before acting. Do not open another picker or repeat submissions.`,
      );
    return withDialogs(
      `Created browser tab browserId=${payload.result.browserId} url=${payload.result.url} on ${payload.result.browserHost.label}. Use this browserId for tab-scoped browser tools.${placement}`,
    );
  }

  if (payload.result.command === "snapshot") {
    return withDialogs(
      [
        `Snapshot captured ${payload.result.stats.nodeCount} node${payload.result.stats.nodeCount === 1 ? "" : "s"} with ${payload.result.stats.refCount} ref${payload.result.stats.refCount === 1 ? "" : "s"}.${placement}`,
        `browserId=${payload.result.browserId}`,
        `Title: ${payload.result.title || "Untitled"}`,
        `URL: ${payload.result.url}`,
        "",
        payload.result.snapshot,
      ].join("\n"),
    );
  }

  if (payload.result.command === "wait") {
    return withDialogs(`Browser wait matched ${payload.result.matched}.`);
  }

  return withDialogs(`Browser ${payload.result.command} complete.`);
}

function appendDialogSummary(
  summary: string,
  dialogs: BrowserToolsResponsePayload["dialogs"],
): string {
  if (!dialogs || dialogs.length === 0) {
    return summary;
  }
  return `${summary}\nHandled browser dialog${dialogs.length === 1 ? "" : "s"}: ${dialogs
    .map((dialog) => `${dialog.action} ${dialog.type} ${JSON.stringify(dialog.message)}`)
    .join("; ")}.`;
}

function summarizeBrowserMediaSuccess(
  result: Extract<BrowserToolsResponsePayload, { ok: true }>["result"],
): string | null {
  if (result.command === "screenshot") {
    return `Captured browser screenshot (${result.width}x${result.height}).`;
  }
  if (result.command === "upload") {
    const count = result.filePaths.length;
    return `Uploaded ${count} file${count === 1 ? "" : "s"} to browser element ${result.ref}.`;
  }
  return null;
}

function summarizeBrowserKeyboardSuccess(
  result: Extract<BrowserToolsResponsePayload, { ok: true }>["result"],
): string | null {
  if (result.command === "type") {
    return result.ref
      ? `Typed into browser element ${result.ref}.`
      : "Typed into the focused browser element.";
  }

  if (result.command === "keypress") {
    return result.ref
      ? `Pressed ${result.key} on browser element ${result.ref}.`
      : `Pressed ${result.key} in the browser.`;
  }

  return null;
}

function summarizeBrowserNavigationSuccess(
  result: Extract<BrowserToolsResponsePayload, { ok: true }>["result"],
): string | null {
  if (result.command === "navigate") {
    return `Navigated browser to ${result.url}.`;
  }

  if (result.command === "back" || result.command === "forward" || result.command === "reload") {
    return `Browser ${result.command} complete.`;
  }

  return null;
}

function summarizeBrowserDiagnosticsSuccess(
  result: Extract<BrowserToolsResponsePayload, { ok: true }>["result"],
): string | null {
  if (result.command === "evaluate") {
    return [
      "Browser evaluate returned:",
      result.resultJson,
      ...(result.truncated ? ["Result was truncated."] : []),
    ].join("\n");
  }

  if (result.command !== "logs") {
    return null;
  }

  const consoleCount = result.console.length;
  const networkCount = result.network.length;
  return `Read ${consoleCount} console log${consoleCount === 1 ? "" : "s"} and ${networkCount} network entr${networkCount === 1 ? "y" : "ies"}.`;
}

function summarizeBrowserRefActionSuccess(
  result: Extract<BrowserToolsResponsePayload, { ok: true }>["result"],
): string | null {
  if (result.command === "click") {
    return `Clicked browser element ${result.ref}.`;
  }

  if (result.command === "fill") {
    return `Filled browser element ${result.ref}.`;
  }

  return null;
}

function summarizeBrowserControlSuccess(
  result: Extract<BrowserToolsResponsePayload, { ok: true }>["result"],
): string | null {
  if (result.command === "select") {
    return `Selected ${result.value} in browser element ${result.ref}.`;
  }

  if (result.command === "hover") {
    return `Hovered browser element ${result.ref}.`;
  }

  if (result.command === "drag") {
    return `Dragged browser element ${result.sourceRef} to ${result.targetRef}.`;
  }

  if (result.command === "scroll") {
    return result.ref
      ? `Scrolled browser element ${result.ref} by ${result.deltaX}, ${result.deltaY}.`
      : `Scrolled browser by ${result.deltaX}, ${result.deltaY}.`;
  }

  if (result.command === "resize") {
    return `Resized browser viewport to ${result.width}x${result.height}.`;
  }

  if (result.command === "close_tab") {
    return `Closed browser tab ${result.browserId}.`;
  }

  return null;
}

function summarizeBrowserError(
  error: Extract<BrowserToolsResponsePayload, { ok: false }>["error"],
): string {
  switch (error.code) {
    case "browser_disabled":
      return "Browser tools are disabled. Enable browser tools on the host, then try again.";
    case "browser_stale_ref":
      return "That browser element reference is stale. Take a new browser snapshot and try again.";
    case "browser_host_ambiguous":
      return [error.message, ...(error.browserHosts ?? []).map(formatBrowserHost)].join("\n");
    default:
      return error.message;
  }
}

function formatBrowserHost(host: BrowserHostTarget): string {
  const capability = host.canOpenTabs ? "" : " (cannot open tabs)";
  const preview = host.canOpenPreviews ? " (conversation previews supported)" : "";
  return `- ${host.label} (${host.browserHostId})${capability}${preview}`;
}
