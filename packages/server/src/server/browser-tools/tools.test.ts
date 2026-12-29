import { readPublicPage } from "./public-page.js";
import * as reader from "./public-page.js";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import type { BrowserToolsExecuteInput } from "./broker.js";
import type { BrowserToolsResponsePayload } from "./errors.js";
import { registerBrowserTools, type RegisterBrowserToolsOptions } from "./tools.js";
import type {
  PaseoToolConfig,
  PaseoToolExecutionContext,
  PaseoToolResult,
} from "../agent/tools/types.js";

const BROWSER_ID = "11111111-1111-4111-8111-111111111111";
const BROWSER_HOST = {
  browserHostId: "22222222-2222-4222-8222-222222222222",
  label: "MacBook Pro · Window 1",
  canOpenTabs: true,
};
const BROWSER_ID_MESSAGE =
  "browserId must be a real id returned by browser_new_tab or browser_list_tabs";
const WAIT_CONDITION_MESSAGE = "browser_wait requires exactly one of text or url";
const HTTP_URL_MESSAGE = "URL must use http/https only";
const WORKSPACE_CONTEXT_MESSAGE =
  "This browser tool needs a workspace. Start the agent from a Paseo workspace before calling browser_new_tab or browser_list_tabs.";

interface RegisteredTool {
  config: PaseoToolConfig;
  handler: (args: unknown, context: PaseoToolExecutionContext) => Promise<PaseoToolResult>;
}

class FakeBrowserBroker {
  public readonly calls: BrowserToolsExecuteInput[] = [];

  public constructor(private response: BrowserToolsResponsePayload = listTabsPayload()) {}

  public listBrowserHosts() {
    return [BROWSER_HOST];
  }

  public setResponse(response: BrowserToolsResponsePayload): void {
    this.response = response;
  }

  public async execute(input: BrowserToolsExecuteInput): Promise<BrowserToolsResponsePayload> {
    this.calls.push(input);
    return this.response;
  }
}

class BrowserToolHarness {
  public readonly broker = new FakeBrowserBroker();
  private readonly tools = new Map<string, RegisteredTool>();

  public constructor(
    private readonly callerAgent: ReturnType<RegisterBrowserToolsOptions["resolveCallerAgent"]> = {
      id: "agent-1",
      cwd: "/repo",
      workspaceId: "wks_workspace_a",
    },
    private readonly callerAgentId: string | null = "agent-1",
    preferAgentBrowser = false,
  ) {
    registerBrowserTools({
      registerTool: (name, config, handler) => {
        this.tools.set(name, { config, handler });
      },
      broker: this.broker,
      preferAgentBrowser,
      ...(this.callerAgentId ? { callerAgentId: this.callerAgentId } : {}),
      resolveCallerAgent: () => this.callerAgent,
    });
  }

  public validate(name: string, input: unknown) {
    return schemaFor(this.get(name).config.inputSchema).safeParse(input);
  }

  public async execute(name: string, input: unknown): Promise<PaseoToolResult> {
    const parsed = schemaFor(this.get(name).config.inputSchema).parse(input);
    return this.get(name).handler(parsed, {});
  }

  public toolNames(): string[] {
    return Array.from(this.tools.keys());
  }

  private get(name: string): RegisteredTool {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`Tool not registered: ${name}`);
    }
    return tool;
  }
}

test("routes by work purpose without opening visible tabs for private work", async () => {
  const h = new BrowserToolHarness(undefined, "agent-1", true);
  h.broker.setResponse(newTabPayload());
  const url = "https://example.com/";
  await h.execute("browser_new_tab", { purpose: "interactive", url });
  await h.execute("browser_new_tab", { purpose: "together", url });
  await h.execute("browser_new_tab", { purpose: "together", url: "http://localhost:8787/" });
  await h.execute("browser_new_tab", { purpose: "together", previewAddress: "@mini:8787" });
  expect(h.broker.calls[0]).toMatchObject({
    agentBrowserIsolation: true,
    command: { args: { url } },
  });
  expect(h.broker.calls[1]?.command.args).toEqual({ chromeSite: url });
  expect(h.broker.calls[2]?.command.args).toEqual({ url: "http://localhost:8787/" });
  expect(h.broker.calls[3]?.command.args).toEqual({ previewAddress: "@mini:8787" });
  for (const input of [
    { purpose: "research", url: "http://localhost/" },
    { purpose: "interactive", previewAddress: "@mini:8787" },
    { purpose: "research", url, profile: "chrome" },
  ]) {
    expect((await h.execute("browser_new_tab", input)).isError).toBe(true);
  }
  expect(h.broker.calls).toHaveLength(4);
});

test("external Chrome requests use a shared picker and send only the site origin", async () => {
  const h = new BrowserToolHarness(undefined, "agent-1", true);
  h.broker.setResponse(newTabPayload());
  await h.execute("browser_new_tab", {
    profile: "chrome",
    url: "https://example.com/form?private=value#secret",
  });
  expect(h.broker.calls[0]?.command).toEqual({
    command: "new_tab",
    args: { chromeSite: "https://example.com/" },
  });
  expect(h.broker.calls[0]).not.toHaveProperty("agentBrowserIsolation");
  for (const url of ["@mini:3000", "http://localhost", "https://user@example.org/"]) {
    expect(
      (await h.execute("browser_new_tab", { profile: "chrome", url })).structuredContent,
    ).toMatchObject({ ok: false });
  }
  expect(h.broker.calls).toHaveLength(1);
});

test("explicit preview is dispatched from this Lead workspace without copying an isolated tab", async () => {
  const harness = new BrowserToolHarness(undefined, "agent-1", true);
  harness.broker.setResponse(newTabPayload());
  const input = { previewAddress: "@mini http://localhost:3170/" };
  await harness.execute("browser_new_tab", input);
  expect(harness.broker.calls).toEqual([
    {
      agentId: "agent-1",
      cwd: "/repo",
      workspaceId: "wks_workspace_a",
      command: { command: "new_tab", args: input },
    },
  ]);
  const denied = await harness.execute("browser_new_tab", { ...input, profile: "agent" });
  expect(denied.structuredContent).toMatchObject({ ok: false });
  expect(harness.broker.calls).toHaveLength(1);
});

test("legacy new-tab url opens an explicit preview in the conversation workspace", async () => {
  const harness = new BrowserToolHarness(undefined, "agent-1", true);
  harness.broker.setResponse(newTabPayload());
  for (const url of ["@mini:3170", "@Mac mini:3170", "@Mac mini http://localhost:3170/"]) {
    await harness.execute("browser_new_tab", { url });
    expect(harness.broker.calls.at(-1)?.agentBrowserIsolation).toBeUndefined();
    expect(harness.broker.calls.at(-1)).toMatchObject({
      agentId: "agent-1",
      workspaceId: "wks_workspace_a",
      command: { command: "new_tab", args: { previewAddress: url } },
    });
    expect(harness.broker.calls.at(-1)?.agentBrowserIsolation).toBeUndefined();
  }
  const conflicting = await harness.execute("browser_new_tab", {
    url: "@mini:3170",
    previewAddress: "@mini:3170",
  });
  const isolated = await harness.execute("browser_new_tab", {
    url: "@mini:3170",
    profile: "agent",
  });
  expect(conflicting.structuredContent).toMatchObject({ ok: false });
  expect(isolated.structuredContent).toMatchObject({ ok: false });
  expect(harness.broker.calls).toHaveLength(3);
});

function schemaFor(inputSchema: PaseoToolConfig["inputSchema"]): z.ZodType {
  if (!inputSchema) {
    return z.object({}).passthrough();
  }
  if (typeof (inputSchema as { safeParse?: unknown }).safeParse === "function") {
    return inputSchema as z.ZodType;
  }
  return z.object(inputSchema as z.ZodRawShape).passthrough();
}

function listTabsPayload(): Extract<BrowserToolsResponsePayload, { ok: true }> {
  return {
    requestId: "req-list-tabs",
    ok: true,
    result: {
      command: "list_tabs",
      tabs: [
        {
          browserId: BROWSER_ID,
          browserHost: BROWSER_HOST,
          url: "https://example.com",
          title: "Example",
          isActive: true,
          isLoading: false,
        },
      ],
    },
  };
}

function newTabPayload(): Extract<BrowserToolsResponsePayload, { ok: true }> {
  return {
    requestId: "req-new-tab",
    ok: true,
    result: {
      command: "new_tab",
      browserId: BROWSER_ID,
      browserHost: BROWSER_HOST,
      workspaceId: "wks_workspace_a",
      url: "https://example.com",
    },
  };
}

function snapshotPayload(): Extract<BrowserToolsResponsePayload, { ok: true }> {
  return {
    requestId: "req-snapshot",
    ok: true,
    result: {
      command: "snapshot",
      browserId: BROWSER_ID,
      workspaceId: "wks_workspace_a",
      url: "https://example.com",
      title: "Example",
      format: "aria-yaml",
      snapshot: '- document "Example"\n  - button "Save" [ref=@e1]',
      truncated: false,
      stats: { nodeCount: 2, refCount: 1, textLength: 50 },
    },
  };
}

function screenshotPayload(): Extract<BrowserToolsResponsePayload, { ok: true }> {
  return {
    requestId: "req-screenshot",
    ok: true,
    result: {
      command: "screenshot",
      browserId: BROWSER_ID,
      mimeType: "image/png",
      dataBase64: "iVBORw0KGgo=",
      width: 800,
      height: 600,
    },
  };
}

const routedToolCases = [
  {
    name: "click",
    toolName: "browser_click",
    input: { browserId: BROWSER_ID, ref: "@e2" },
    command: {
      command: "click",
      args: {
        browserId: BROWSER_ID,
        ref: "@e2",
        button: "left",
        doubleClick: false,
        modifiers: [],
      },
    },
    payload: {
      requestId: "req-click",
      ok: true,
      result: { command: "click", browserId: BROWSER_ID, ref: "@e2" },
    },
    content: [{ type: "text", text: "Clicked browser element @e2." }],
  },
  {
    name: "click options",
    toolName: "browser_click",
    input: {
      browserId: BROWSER_ID,
      ref: "@e2",
      button: "right",
      doubleClick: true,
      modifiers: ["Control", "Shift"],
    },
    command: {
      command: "click",
      args: {
        browserId: BROWSER_ID,
        ref: "@e2",
        button: "right",
        doubleClick: true,
        modifiers: ["Control", "Shift"],
      },
    },
    payload: {
      requestId: "req-click",
      ok: true,
      result: { command: "click", browserId: BROWSER_ID, ref: "@e2" },
    },
    content: [{ type: "text", text: "Clicked browser element @e2." }],
  },
  {
    name: "fill",
    toolName: "browser_fill",
    input: { browserId: BROWSER_ID, ref: "@e1", value: "Ada" },
    command: { command: "fill", args: { browserId: BROWSER_ID, ref: "@e1", value: "Ada" } },
    payload: {
      requestId: "req-fill",
      ok: true,
      result: { command: "fill", browserId: BROWSER_ID, ref: "@e1" },
    },
    content: [{ type: "text", text: "Filled browser element @e1." }],
  },
  {
    name: "type",
    toolName: "browser_type",
    input: { browserId: BROWSER_ID, ref: "@e1", text: "Ada" },
    command: { command: "type", args: { browserId: BROWSER_ID, ref: "@e1", text: "Ada" } },
    payload: {
      requestId: "req-type",
      ok: true,
      result: { command: "type", browserId: BROWSER_ID, ref: "@e1" },
    },
    content: [{ type: "text", text: "Typed into browser element @e1." }],
  },
  {
    name: "keypress",
    toolName: "browser_keypress",
    input: { browserId: BROWSER_ID, key: "Enter" },
    command: { command: "keypress", args: { browserId: BROWSER_ID, key: "Enter" } },
    payload: {
      requestId: "req-keypress",
      ok: true,
      result: { command: "keypress", browserId: BROWSER_ID, key: "Enter" },
    },
    content: [{ type: "text", text: "Pressed Enter in the browser." }],
  },
  {
    name: "back",
    toolName: "browser_back",
    input: { browserId: BROWSER_ID },
    command: { command: "back", args: { browserId: BROWSER_ID } },
    payload: {
      requestId: "req-back",
      ok: true,
      result: { command: "back", browserId: BROWSER_ID },
    },
    content: [{ type: "text", text: "Browser back complete." }],
  },
  {
    name: "screenshot",
    toolName: "browser_screenshot",
    input: { browserId: BROWSER_ID },
    command: { command: "screenshot", args: { browserId: BROWSER_ID, fullPage: false } },
    payload: screenshotPayload(),
    content: [
      { type: "text", text: "Captured browser screenshot (800x600)." },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ],
    structuredResult: {
      command: "screenshot",
      browserId: BROWSER_ID,
      mimeType: "image/png",
      width: 800,
      height: 600,
    },
  },
  {
    name: "logs",
    toolName: "browser_logs",
    input: { browserId: BROWSER_ID },
    command: { command: "logs", args: { browserId: BROWSER_ID, maxEntries: 50 } },
    payload: {
      requestId: "req-logs",
      ok: true,
      result: {
        command: "logs",
        browserId: BROWSER_ID,
        console: [{ level: "info", message: "ready", timestamp: 10 }],
        network: [
          {
            url: "https://example.com/app.js",
            type: "script",
            startTime: 1,
            duration: 2,
          },
        ],
      },
    },
    content: [{ type: "text", text: "Read 1 console log and 1 network entry." }],
  },
  {
    name: "full page screenshot",
    toolName: "browser_screenshot",
    input: { browserId: BROWSER_ID, fullPage: true },
    command: { command: "screenshot", args: { browserId: BROWSER_ID, fullPage: true } },
    payload: {
      requestId: "req-full-page",
      ok: true,
      result: {
        command: "screenshot",
        browserId: BROWSER_ID,
        mimeType: "image/png",
        dataBase64: "iVBORw0KGgo=",
        width: 390,
        height: 1200,
      },
    },
    content: [
      { type: "text", text: "Captured browser screenshot (390x1200)." },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ],
    structuredResult: {
      command: "screenshot",
      browserId: BROWSER_ID,
      mimeType: "image/png",
      width: 390,
      height: 1200,
    },
  },
  {
    name: "upload",
    toolName: "browser_upload",
    input: { browserId: BROWSER_ID, ref: "@e1", filePaths: ["/tmp/file.txt"] },
    command: {
      command: "upload",
      args: { browserId: BROWSER_ID, ref: "@e1", filePaths: ["/tmp/file.txt"] },
    },
    payload: {
      requestId: "req-upload",
      ok: true,
      result: {
        command: "upload",
        browserId: BROWSER_ID,
        ref: "@e1",
        filePaths: ["/tmp/file.txt"],
      },
    },
    content: [{ type: "text", text: "Uploaded 1 file to browser element @e1." }],
  },
  {
    name: "select",
    toolName: "browser_select",
    input: { browserId: BROWSER_ID, ref: "@e3", value: "us" },
    command: { command: "select", args: { browserId: BROWSER_ID, ref: "@e3", value: "us" } },
    payload: {
      requestId: "req-select",
      ok: true,
      result: { command: "select", browserId: BROWSER_ID, ref: "@e3", value: "us" },
    },
    content: [{ type: "text", text: "Selected us in browser element @e3." }],
  },
  {
    name: "hover",
    toolName: "browser_hover",
    input: { browserId: BROWSER_ID, ref: "@e4" },
    command: { command: "hover", args: { browserId: BROWSER_ID, ref: "@e4" } },
    payload: {
      requestId: "req-hover",
      ok: true,
      result: { command: "hover", browserId: BROWSER_ID, ref: "@e4" },
    },
    content: [{ type: "text", text: "Hovered browser element @e4." }],
  },
  {
    name: "drag",
    toolName: "browser_drag",
    input: { browserId: BROWSER_ID, sourceRef: "@e4", targetRef: "@e5" },
    command: {
      command: "drag",
      args: { browserId: BROWSER_ID, sourceRef: "@e4", targetRef: "@e5" },
    },
    payload: {
      requestId: "req-drag",
      ok: true,
      result: { command: "drag", browserId: BROWSER_ID, sourceRef: "@e4", targetRef: "@e5" },
    },
    content: [{ type: "text", text: "Dragged browser element @e4 to @e5." }],
  },
  {
    name: "evaluate",
    toolName: "browser_evaluate",
    input: { browserId: BROWSER_ID, function: "(element) => element.textContent", ref: "@e1" },
    command: {
      command: "evaluate",
      args: { browserId: BROWSER_ID, function: "(element) => element.textContent", ref: "@e1" },
    },
    payload: {
      requestId: "req-evaluate",
      ok: true,
      result: {
        command: "evaluate",
        browserId: BROWSER_ID,
        resultJson: '"Save"',
        truncated: false,
      },
    },
    content: [{ type: "text", text: 'Browser evaluate returned:\n"Save"' }],
  },
  {
    name: "scroll",
    toolName: "browser_scroll",
    input: { browserId: BROWSER_ID, ref: "@e1", deltaX: 0, deltaY: 400 },
    command: {
      command: "scroll",
      args: { browserId: BROWSER_ID, ref: "@e1", deltaX: 0, deltaY: 400 },
    },
    payload: {
      requestId: "req-scroll",
      ok: true,
      result: {
        command: "scroll",
        browserId: BROWSER_ID,
        ref: "@e1",
        deltaX: 0,
        deltaY: 400,
      },
    },
    content: [{ type: "text", text: "Scrolled browser element @e1 by 0, 400." }],
  },
  {
    name: "resize",
    toolName: "browser_resize",
    input: { browserId: BROWSER_ID, width: 1024, height: 768 },
    command: {
      command: "resize",
      args: { browserId: BROWSER_ID, width: 1024, height: 768 },
    },
    payload: {
      requestId: "req-resize",
      ok: true,
      result: {
        command: "resize",
        browserId: BROWSER_ID,
        width: 1024,
        height: 768,
      },
    },
    content: [{ type: "text", text: "Resized browser viewport to 1024x768." }],
  },
  {
    name: "close_tab",
    toolName: "browser_close_tab",
    input: { browserId: BROWSER_ID },
    command: {
      command: "close_tab",
      args: { browserId: BROWSER_ID },
    },
    payload: {
      requestId: "req-close-tab",
      ok: true,
      result: {
        command: "close_tab",
        browserId: BROWSER_ID,
      },
    },
    content: [{ type: "text", text: `Closed browser tab ${BROWSER_ID}.` }],
  },
] satisfies Array<{
  name: string;
  toolName: string;
  input: Record<string, unknown>;
  command: BrowserToolsExecuteInput["command"];
  payload: Extract<BrowserToolsResponsePayload, { ok: true }>;
  content: PaseoToolResult["content"];
}>;

const brokerErrorCases = [
  {
    name: "typed timeout errors",
    toolName: "browser_snapshot",
    input: { browserId: BROWSER_ID },
    payload: {
      requestId: "req-timeout",
      ok: false,
      error: {
        code: "browser_timeout",
        message:
          "The browser host did not respond within 15000ms. Try again or check the browser host.",
        retryable: true,
      },
    },
    content: [
      {
        type: "text",
        text: "The browser host did not respond within 15000ms. Try again or check the browser host.",
      },
    ],
    context: {
      agentId: "agent-1",
      cwd: "/repo",
      workspaceId: "wks_workspace_a",
      browserId: BROWSER_ID,
    },
  },
  {
    name: "expired wait conditions",
    toolName: "browser_wait",
    input: { browserId: BROWSER_ID, text: "Example Domain" },
    payload: {
      requestId: "req-wait",
      ok: false,
      error: {
        code: "browser_timeout",
        message: "Timed out waiting for browser text: Example Domain",
        retryable: true,
      },
    },
    content: [
      {
        type: "text",
        text: "Timed out waiting for browser text: Example Domain",
      },
    ],
    context: {
      agentId: "agent-1",
      cwd: "/repo",
      workspaceId: "wks_workspace_a",
      browserId: BROWSER_ID,
    },
  },
  {
    name: "screenshot no-frame errors",
    toolName: "browser_screenshot",
    input: { browserId: BROWSER_ID },
    payload: {
      requestId: "req-no-frame",
      ok: false,
      error: {
        code: "screenshot_no_frame",
        message: "The tab has not painted yet. Retry the screenshot.",
        retryable: true,
      },
    },
    content: [
      {
        type: "text",
        text: "The tab has not painted yet. Retry the screenshot.",
      },
    ],
    context: {
      agentId: "agent-1",
      cwd: "/repo",
      workspaceId: "wks_workspace_a",
      browserId: BROWSER_ID,
    },
  },
] satisfies Array<{
  name: string;
  toolName: string;
  input: Record<string, unknown>;
  payload: Extract<BrowserToolsResponsePayload, { ok: false }>;
  content: PaseoToolResult["content"];
  context: Record<string, unknown>;
}>;

describe("registerBrowserTools", () => {
  test("registers the kept browser automation tools only", () => {
    const harness = new BrowserToolHarness();

    expect(harness.toolNames()).toEqual([
      "browser_list_hosts",
      "browser_list_tabs",
      "browser_read_page",
      "browser_new_tab",
      "browser_snapshot",
      "browser_click",
      "browser_fill",
      "browser_wait",
      "browser_type",
      "browser_keypress",
      "browser_navigate",
      "browser_back",
      "browser_forward",
      "browser_reload",
      "browser_screenshot",
      "browser_upload",
      "browser_hover",
      "browser_select",
      "browser_drag",
      "browser_logs",
      "browser_evaluate",
      "browser_scroll",
      "browser_resize",
      "browser_close_tab",
    ]);
  });

  test("discovers the user tab and the bound agent tab without mixing their routes", async () => {
    const harness = new BrowserToolHarness(undefined, "agent-1", true);
    harness.broker.execute = async (input) => {
      harness.broker.calls.push(input);
      const payload = listTabsPayload();
      if (input.agentBrowserIsolation && payload.result.command === "list_tabs") {
        payload.result.tabs[0]!.browserId = "agent-browser-" + BROWSER_ID;
      }
      return payload;
    };
    const result = await harness.execute("browser_list_tabs", {});
    expect(result.structuredContent).toMatchObject({
      result: { tabs: [{ browserId: "agent-browser-" + BROWSER_ID }, { browserId: BROWSER_ID }] },
    });
    expect(harness.broker.calls.map((c) => c.workspaceId)).toEqual([
      "wks_workspace_a",
      "wks_workspace_a",
    ]);
    await harness.execute("browser_list_tabs", { profile: "agent" });
    await harness.execute("browser_list_tabs", { profile: "shared" });
    expect(harness.broker.calls.map((c) => c.agentBrowserIsolation)).toEqual([
      true,
      undefined,
      true,
      undefined,
    ]);
  });

  test("rechecks an empty registry during reattachment and reuses the shared id", async () => {
    const harness = new BrowserToolHarness(undefined, "agent-1", true);
    harness.broker.execute = async (input) => {
      harness.broker.calls.push(input);
      if (harness.broker.calls.length === 4) return listTabsPayload();
      return { requestId: "empty", ok: true, result: { command: "list_tabs", tabs: [] } };
    };
    const result = await harness.execute("browser_list_tabs", {});
    expect(result.structuredContent).toMatchObject({
      result: { tabs: [{ browserId: BROWSER_ID }] },
    });
    expect(harness.broker.calls.every((c) => c.command.command === "list_tabs")).toBe(true);
  });

  test("reports partial discovery and preserves the visible shared tab", async () => {
    const harness = new BrowserToolHarness(undefined, "agent-1", true);
    harness.broker.execute = async (input) =>
      input.agentBrowserIsolation
        ? {
            requestId: "failed",
            ok: false,
            error: { code: "browser_timeout", message: "timeout", retryable: true },
          }
        : listTabsPayload();
    const result = await harness.execute("browser_list_tabs", {});
    expect(result.structuredContent).toMatchObject({
      unavailableProfile: "agent",
      result: { tabs: [{ browserId: BROWSER_ID }] },
    });
  });

  test("lists Chrome approval status in both tool output forms", async () => {
    const harness = new BrowserToolHarness();
    const payload = listTabsPayload();
    if (payload.result.command !== "list_tabs") throw Error("expected tab list");
    Object.assign(payload.result.tabs[0]!, {
      chromeStatus: "awaiting_tab",
      url: "https://example.org/",
    });
    harness.broker.setResponse(payload);
    const response = await harness.execute("browser_list_tabs", { profile: "shared" });
    expect(JSON.stringify(response.content)).toContain(
      "chromeStatus=awaiting_tab url=https://example.org/",
    );
    expect(response.structuredContent).toMatchObject({
      result: { tabs: [{ chromeStatus: "awaiting_tab" }] },
    });
  });
  test("list shows right-panel selection independently of the browser profile and active flag", async () => {
    const harness = new BrowserToolHarness();
    const payload = listTabsPayload();
    if (payload.result.command !== "list_tabs") throw Error("expected tab list");
    Object.assign(payload.result.tabs[0]!, {
      panel: "right",
      selectedInPanel: true,
      panelHidden: false,
      shownBeside: true,
      isActive: false,
    });
    harness.broker.setResponse(payload);
    const response = await harness.execute("browser_list_tabs", {});
    expect(JSON.stringify(response.content)).toContain(
      "profile=shared panel=right selectedInPanel=true panelHidden=false shownBeside=true",
    );
    expect(response.structuredContent).toMatchObject({ result: { tabs: [{ shownBeside: true }] } });
  });

  test("list tabs sends workspace in the request envelope", async () => {
    const harness = new BrowserToolHarness();

    const response = await harness.execute("browser_list_tabs", {});

    expect(harness.broker.calls).toEqual([
      {
        agentId: "agent-1",
        cwd: "/repo",
        workspaceId: "wks_workspace_a",
        command: { command: "list_tabs", args: {} },
      },
    ]);
    expect(response.content).toEqual([
      {
        type: "text",
        text: `Found 1 Neko browser tab. Use these browserId values for tab-scoped browser tools.\n- browserId=${BROWSER_ID} active profile=shared title="Example" url=https://example.com host="${BROWSER_HOST.label}"`,
      },
    ]);
  });

  test("new tab sends workspace in the request envelope", async () => {
    const harness = new BrowserToolHarness();
    harness.broker.setResponse(newTabPayload());

    const response = await harness.execute("browser_new_tab", { url: "https://example.com" });

    expect(harness.broker.calls).toEqual([
      {
        agentBrowserIsolation: true,
        agentId: "agent-1",
        cwd: "/repo",
        workspaceId: "wks_workspace_a",
        command: { command: "new_tab", args: { url: "https://example.com" } },
      },
    ]);
    expect(response.content).toEqual([
      {
        type: "text",
        text: `Created browser tab browserId=${BROWSER_ID} url=https://example.com on ${BROWSER_HOST.label}. Use this browserId for tab-scoped browser tools.`,
      },
    ]);
  });

  test("lists labeled browser hosts and passes the selected ID for new tabs", async () => {
    const harness = new BrowserToolHarness();
    const [host] = harness.broker.listBrowserHosts();
    const hosts = await harness.execute("browser_list_hosts", {});
    expect(hosts.structuredContent).toEqual({ browserHosts: [host] });
    expect(hosts.content).toEqual([
      { type: "text", text: `Connected browser hosts\n- ${host.label} (${host.browserHostId})` },
    ]);
    expect(harness.broker.calls).toEqual([]);

    harness.broker.setResponse({
      requestId: "ambiguous",
      ok: false,
      error: {
        code: "browser_host_ambiguous",
        message: "Choose a browser host.",
        retryable: false,
        browserHosts: [host],
      },
    });
    const ambiguous = await harness.execute("browser_new_tab", {});
    expect(ambiguous.structuredContent).toMatchObject({
      ok: false,
      error: { code: "browser_host_ambiguous", browserHosts: [host] },
    });
    expect(ambiguous.content).toEqual([
      { type: "text", text: `Choose a browser host.\n- ${host.label} (${host.browserHostId})` },
    ]);

    harness.broker.setResponse(newTabPayload());
    await harness.execute("browser_new_tab", { browserHostId: host.browserHostId });
    expect(harness.broker.calls.at(-1)).toMatchObject({
      browserHostId: host.browserHostId,
      command: { command: "new_tab", args: {} },
    });
  });

  test.each([
    {
      name: "navigate accepts localhost without a scheme as http",
      toolName: "browser_navigate",
      input: { browserId: BROWSER_ID, url: "localhost:3000" },
      expected: { browserId: BROWSER_ID, url: "http://localhost:3000" },
    },
    {
      name: "new tab accepts a domain path without a scheme as http",
      toolName: "browser_new_tab",
      input: { url: "example.com/x" },
      expected: { url: "http://example.com/x" },
    },
    {
      name: "navigate accepts a single-label host with a port as http",
      toolName: "browser_navigate",
      input: { browserId: BROWSER_ID, url: "devbox:8080" },
      expected: { browserId: BROWSER_ID, url: "http://devbox:8080" },
    },
    {
      name: "navigate accepts an IPv6 host with a port as http",
      toolName: "browser_navigate",
      input: { browserId: BROWSER_ID, url: "[::1]:5173" },
      expected: { browserId: BROWSER_ID, url: "http://[::1]:5173" },
    },
    {
      name: "navigate trims whitespace around a URL",
      toolName: "browser_navigate",
      input: { browserId: BROWSER_ID, url: "  https://example.com/x  " },
      expected: { browserId: BROWSER_ID, url: "https://example.com/x" },
    },
    {
      name: "navigate keeps https URLs unchanged",
      toolName: "browser_navigate",
      input: { browserId: BROWSER_ID, url: "https://example.com/x" },
      expected: { browserId: BROWSER_ID, url: "https://example.com/x" },
    },
  ])("$name", ({ toolName, input, expected }) => {
    const harness = new BrowserToolHarness();

    const parsed = harness.validate(toolName, input);

    expect(parsed).toEqual({ success: true, data: expected });
  });

  test.each([
    {
      name: "navigate rejects file URLs",
      toolName: "browser_navigate",
      input: { browserId: BROWSER_ID, url: "file:///tmp/index.html" },
    },
    {
      name: "new tab rejects file URLs",
      toolName: "browser_new_tab",
      input: { url: "file:///tmp/index.html" },
    },
    {
      name: "navigate rejects invalid ports",
      toolName: "browser_navigate",
      input: { browserId: BROWSER_ID, url: "devbox:99999" },
    },
    {
      name: "navigate rejects URLs with spaces",
      toolName: "browser_navigate",
      input: { browserId: BROWSER_ID, url: "dev box:8080" },
    },
  ])("$name", ({ toolName, input }) => {
    const harness = new BrowserToolHarness();

    const parsed = harness.validate(toolName, input);

    expect(parsed).toMatchObject({
      success: false,
      error: { issues: [expect.objectContaining({ message: HTTP_URL_MESSAGE })] },
    });
  });

  test("list tabs tells agents without a workspace how to proceed", async () => {
    const harness = new BrowserToolHarness({ id: "agent-1", cwd: "/repo" });

    const response = await harness.execute("browser_list_tabs", {});

    expect(harness.broker.calls).toEqual([]);
    expect(response.content).toEqual([{ type: "text", text: WORKSPACE_CONTEXT_MESSAGE }]);
    expect(response.structuredContent).toEqual({
      ok: false,
      error: {
        code: "browser_denied",
        message: WORKSPACE_CONTEXT_MESSAGE,
        retryable: false,
      },
      context: {
        agentId: "agent-1",
        cwd: "/repo",
      },
    });
  });

  test("new tab tells agents without a workspace how to proceed", async () => {
    const harness = new BrowserToolHarness({ id: "agent-1", cwd: "/repo" });

    const response = await harness.execute("browser_new_tab", {});

    expect(harness.broker.calls).toEqual([]);
    expect(response.content).toEqual([{ type: "text", text: WORKSPACE_CONTEXT_MESSAGE }]);
    expect(response.structuredContent).toEqual({
      ok: false,
      error: {
        code: "browser_denied",
        message: WORKSPACE_CONTEXT_MESSAGE,
        retryable: false,
      },
      context: {
        agentId: "agent-1",
        cwd: "/repo",
      },
    });
  });

  test("requests an explicit side reveal and reports the verified placement", async () => {
    const harness = new BrowserToolHarness();
    const payload = snapshotPayload();
    if (payload.result.command !== "snapshot") throw Error("snapshot expected");
    payload.result.shownBeside = true;
    harness.broker.setResponse(payload);
    const response = await harness.execute("browser_snapshot", {
      browserId: BROWSER_ID,
      showBeside: true,
    });
    expect(harness.broker.calls[0]?.command).toEqual({
      command: "snapshot",
      args: { browserId: BROWSER_ID, showBeside: true },
    });
    expect(JSON.stringify(response.content)).toContain("Right panel selected.");
  });

  test("keeps agent checks hidden unless a shared tab is explicitly requested", async () => {
    const h = new BrowserToolHarness(undefined, "agent-1", true);
    const url = "https://example.com";
    await h.execute("browser_new_tab", { url });
    await h.execute("browser_new_tab", { profile: "shared", url });
    await h.execute("browser_new_tab", { browserHostId: "desktop" });
    expect(h.broker.calls.map((call) => call.agentBrowserIsolation)).toEqual([
      true,
      undefined,
      true,
    ]);
  });
  test("defaults new agent tabs to hidden even without a profile preference", async () => {
    const h = new BrowserToolHarness();
    await h.execute("browser_new_tab", { url: "https://example.com" });
    expect(h.broker.calls[0]?.agentBrowserIsolation).toBe(true);
    await h.execute("browser_new_tab", { url: "https://example.com", profile: "agent" });
    expect(h.broker.calls[1]?.agentBrowserIsolation).toBe(true);
    const browserId = "agent-browser-" + BROWSER_ID;
    await h.execute("browser_snapshot", { browserId, showBeside: true });
    expect(h.broker.calls[2]).toMatchObject({
      agentBrowserIsolation: true,
      agentId: "agent-1",
      command: { command: "snapshot", args: { browserId, showBeside: true } },
    });
    expect(h.broker.calls).toHaveLength(3);
  });
  test("reads an explicitly shown agent tab through its own profile", async () => {
    const h = new BrowserToolHarness(undefined, "agent-1", true);
    const browserId = "agent-browser-" + BROWSER_ID;
    h.broker.execute = async (input) => {
      h.broker.calls.push(input);
      if (input.command.command === "snapshot") {
        const read = snapshotPayload();
        if (read.result.command === "snapshot")
          Object.assign(read.result, { browserId, shownBeside: true });
        return read;
      }
      const payload = listTabsPayload();
      if (payload.result.command === "list_tabs")
        Object.assign(payload.result.tabs[0]!, {
          browserId,
          shownBeside: Boolean(input.agentBrowserIsolation),
        });
      return payload;
    };
    const response = await h.execute("browser_snapshot", { browserId: "beside" });
    expect(JSON.stringify(response.content)).toContain("browserId=" + browserId);
    expect(h.broker.calls[2]).toMatchObject({
      agentBrowserIsolation: true,
      command: { command: "snapshot", args: { browserId } },
    });
  });
  test("reads the visible shared tab in one model call without moving it", async () => {
    const h = new BrowserToolHarness(undefined, "agent-1", true);
    expect(h.validate("browser_snapshot", { browserId: "beside" }).success).toBe(true);
    h.broker.execute = async (input) => {
      h.broker.calls.push(input);
      if (input.command.command === "snapshot") {
        const read = snapshotPayload();
        if (read.result.command === "snapshot") read.result.shownBeside = true;
        return read;
      }
      const payload = listTabsPayload();
      if (payload.result.command === "list_tabs")
        payload.result.tabs[0]!.shownBeside = !input.agentBrowserIsolation;
      return payload;
    };
    const result = await h.execute("browser_snapshot", { browserId: "beside", showBeside: true });
    expect(JSON.stringify(result.content)).toContain("browserId=" + BROWSER_ID);
    expect(h.broker.calls.map((c) => c.command.command)).toEqual(["list_tabs", "snapshot"]);
    expect(h.broker.calls[1]?.command.args).toEqual({ browserId: BROWSER_ID });
    expect(h.broker.calls[1]?.browserHostId).toBe(BROWSER_HOST.browserHostId);
  });
  test("drops stale content if the right panel changed during capture", async () => {
    const h = new BrowserToolHarness();
    h.broker.execute = async (input) => {
      if (input.command.command === "snapshot") return snapshotPayload();
      const payload = listTabsPayload();
      if (payload.result.command === "list_tabs") payload.result.tabs[0]!.shownBeside = true;
      return payload;
    };
    const result = await h.execute("browser_snapshot", { browserId: "beside" });
    expect(result.structuredContent).toMatchObject({ ok: false });
    expect(JSON.stringify(result.content)).not.toContain("Save");
  });
  test.each([true, false])(
    "rejects missing or ambiguous shared selection (visible=%s)",
    async (shown) => {
      const h = new BrowserToolHarness(undefined, "agent-1", true);
      const payload = listTabsPayload();
      if (payload.result.command === "list_tabs") {
        const tab = payload.result.tabs[0]!;
        tab.shownBeside = shown;
        if (shown)
          payload.result.tabs.push({ ...tab, browserId: "22222222-2222-4222-8222-222222222222" });
      }
      h.broker.setResponse(payload);
      const result = await h.execute("browser_snapshot", { browserId: "beside" });
      expect(result.structuredContent).toMatchObject({ ok: false });
      expect(h.broker.calls.every((c) => c.command.command === "list_tabs")).toBe(true);
    },
  );

  test("snapshot rejects calls without a browser id", () => {
    const harness = new BrowserToolHarness();

    const parsed = harness.validate("browser_snapshot", {});

    expect(parsed).toMatchObject({
      success: false,
      error: { issues: [expect.objectContaining({ message: BROWSER_ID_MESSAGE })] },
    });
  });

  test("snapshot rejects hallucinated browser ids", () => {
    const harness = new BrowserToolHarness();

    const parsed = harness.validate("browser_snapshot", { browserId: "default" });

    expect(parsed).toMatchObject({
      success: false,
      error: { issues: [expect.objectContaining({ message: BROWSER_ID_MESSAGE })] },
    });
  });

  test("snapshot sends browser id in command args only", async () => {
    const harness = new BrowserToolHarness();
    harness.broker.setResponse(snapshotPayload());

    const response = await harness.execute("browser_snapshot", { browserId: BROWSER_ID });

    expect(harness.broker.calls).toEqual([
      {
        agentId: "agent-1",
        cwd: "/repo",
        workspaceId: "wks_workspace_a",
        command: { command: "snapshot", args: { browserId: BROWSER_ID } },
      },
    ]);
    expect(response.structuredContent).toEqual({
      ok: true,
      result: {
        command: "snapshot",
        browserId: BROWSER_ID,
        workspaceId: "wks_workspace_a",
        url: "https://example.com",
        title: "Example",
        format: "aria-yaml",
        snapshot: '- document "Example"\n  - button "Save" [ref=@e1]',
        truncated: false,
        stats: { nodeCount: 2, refCount: 1, textLength: 50 },
      },
      context: {
        agentId: "agent-1",
        cwd: "/repo",
        workspaceId: "wks_workspace_a",
        browserId: BROWSER_ID,
      },
    });
  });

  test.each(routedToolCases)(
    "$name routes browser id in command args and workspace id in the envelope",
    async ({ toolName, input, command, payload, content, structuredResult }) => {
      const harness = new BrowserToolHarness();
      harness.broker.setResponse(payload);

      const response = await harness.execute(toolName, input);

      expect(harness.broker.calls).toEqual([
        {
          agentId: "agent-1",
          cwd: "/repo",
          workspaceId: "wks_workspace_a",
          command,
        },
      ]);
      expect(response.content).toEqual(content);
      expect(response.structuredContent).toEqual({
        ok: payload.ok,
        result: structuredResult ?? payload.result,
        context: {
          agentId: "agent-1",
          cwd: "/repo",
          workspaceId: "wks_workspace_a",
          browserId: BROWSER_ID,
        },
      });
    },
  );

  test.each(brokerErrorCases)(
    "$name keep broker error summaries model-actionable",
    async ({ toolName, input, payload, content, context }) => {
      const harness = new BrowserToolHarness();
      harness.broker.setResponse(payload);

      const response = await harness.execute(toolName, input);

      expect(response.content).toEqual(content);
      expect(response.structuredContent).toEqual({
        ok: false,
        error: payload.error,
        context,
      });
    },
  );

  test("success responses include handled dialog metadata and a text note", async () => {
    const harness = new BrowserToolHarness();
    const payload: Extract<BrowserToolsResponsePayload, { ok: true }> = {
      requestId: "req-click",
      ok: true,
      result: { command: "click", browserId: BROWSER_ID, ref: "@e1" },
      dialogs: [
        {
          type: "confirm",
          message: "Delete item?",
          action: "dismissed",
          timestamp: 123,
        },
      ],
    };
    harness.broker.setResponse(payload);

    const response = await harness.execute("browser_click", { browserId: BROWSER_ID, ref: "@e1" });

    expect(response.content).toEqual([
      {
        type: "text",
        text: 'Clicked browser element @e1.\nHandled browser dialog: dismissed confirm "Delete item?".',
      },
    ]);
    expect(response.structuredContent).toEqual({
      ok: true,
      result: payload.result,
      dialogs: payload.dialogs,
      context: {
        agentId: "agent-1",
        cwd: "/repo",
        workspaceId: "wks_workspace_a",
        browserId: BROWSER_ID,
      },
    });
  });

  test("failure responses include handled dialog metadata and a text note", async () => {
    const harness = new BrowserToolHarness();
    const payload: Extract<BrowserToolsResponsePayload, { ok: false }> = {
      requestId: "req-wait",
      ok: false,
      error: {
        code: "browser_timeout",
        message: "Timed out waiting for browser URL: /next",
        retryable: true,
      },
      dialogs: [
        {
          type: "beforeunload",
          message: "Leave site?",
          action: "dismissed",
          timestamp: 124,
        },
      ],
    };
    harness.broker.setResponse(payload);

    const response = await harness.execute("browser_wait", {
      browserId: BROWSER_ID,
      url: "/next",
    });

    expect(response.content).toEqual([
      {
        type: "text",
        text: 'Timed out waiting for browser URL: /next\nHandled browser dialog: dismissed beforeunload "Leave site?".',
      },
    ]);
    expect(response.structuredContent).toEqual({
      ok: false,
      error: payload.error,
      dialogs: payload.dialogs,
      context: {
        agentId: "agent-1",
        cwd: "/repo",
        workspaceId: "wks_workspace_a",
        browserId: BROWSER_ID,
      },
    });
  });

  test("wait rejects calls without a condition", () => {
    const harness = new BrowserToolHarness();

    const parsed = harness.validate("browser_wait", { browserId: BROWSER_ID });

    expect(parsed).toMatchObject({
      success: false,
      error: { issues: [expect.objectContaining({ message: WAIT_CONDITION_MESSAGE })] },
    });
  });

  test("wait rejects empty calls", () => {
    const harness = new BrowserToolHarness();

    const parsed = harness.validate("browser_wait", {});

    expect(parsed).toMatchObject({
      success: false,
      error: { issues: [expect.objectContaining({ message: BROWSER_ID_MESSAGE })] },
    });
  });

  test("wait rejects calls with both text and url", () => {
    const harness = new BrowserToolHarness();

    const parsed = harness.validate("browser_wait", {
      browserId: BROWSER_ID,
      text: "Ready",
      url: "/ready",
    });

    expect(parsed).toMatchObject({
      success: false,
      error: { issues: [expect.objectContaining({ message: WAIT_CONDITION_MESSAGE })] },
    });
  });

  test("wait sends the text condition and extends the broker timeout", async () => {
    const harness = new BrowserToolHarness();
    harness.broker.setResponse({
      requestId: "req-wait",
      ok: true,
      result: { command: "wait", browserId: BROWSER_ID, matched: "text" },
    });

    const response = await harness.execute("browser_wait", {
      browserId: BROWSER_ID,
      text: "Ready",
      timeoutMs: 1000,
    });

    expect(harness.broker.calls).toEqual([
      {
        agentId: "agent-1",
        cwd: "/repo",
        workspaceId: "wks_workspace_a",
        timeoutMs: 2000,
        command: {
          command: "wait",
          args: { browserId: BROWSER_ID, text: "Ready", timeoutMs: 1000 },
        },
      },
    ]);
    expect(response.content).toEqual([{ type: "text", text: "Browser wait matched text." }]);
  });

  test.each([
    { toolName: "browser_snapshot", input: { browserId: BROWSER_ID } },
    { toolName: "browser_click", input: { browserId: BROWSER_ID, ref: "@e1" } },
    { toolName: "browser_fill", input: { browserId: BROWSER_ID, ref: "@e1", value: "Ada" } },
    { toolName: "browser_wait", input: { browserId: BROWSER_ID, text: "Ready" } },
    { toolName: "browser_type", input: { browserId: BROWSER_ID, text: "Ada" } },
    { toolName: "browser_keypress", input: { browserId: BROWSER_ID, key: "Enter" } },
    { toolName: "browser_navigate", input: { browserId: BROWSER_ID, url: "https://example.com" } },
    { toolName: "browser_back", input: { browserId: BROWSER_ID } },
    { toolName: "browser_forward", input: { browserId: BROWSER_ID } },
    { toolName: "browser_reload", input: { browserId: BROWSER_ID } },
    { toolName: "browser_screenshot", input: { browserId: BROWSER_ID } },
    {
      toolName: "browser_upload",
      input: { browserId: BROWSER_ID, ref: "@e1", filePaths: ["a.txt"] },
    },
    { toolName: "browser_hover", input: { browserId: BROWSER_ID, ref: "@e1" } },
    { toolName: "browser_select", input: { browserId: BROWSER_ID, ref: "@e1", value: "fr" } },
    {
      toolName: "browser_drag",
      input: { browserId: BROWSER_ID, sourceRef: "@e1", targetRef: "@e2" },
    },
    { toolName: "browser_logs", input: { browserId: BROWSER_ID } },
    { toolName: "browser_evaluate", input: { browserId: BROWSER_ID, function: "() => 1" } },
    { toolName: "browser_scroll", input: { browserId: BROWSER_ID, deltaX: 0, deltaY: 100 } },
    { toolName: "browser_resize", input: { browserId: BROWSER_ID, width: 800, height: 600 } },
    { toolName: "browser_close_tab", input: { browserId: BROWSER_ID } },
  ])("$toolName returns browser_denied when workspaceId is absent", async ({ toolName, input }) => {
    for (const harness of [
      new BrowserToolHarness({ id: "agent-1", cwd: "/repo" }),
      new BrowserToolHarness(null, null),
    ]) {
      const response = await harness.execute(toolName, input);

      expect(harness.broker.calls).toEqual([]);
      expect(response.content).toEqual([{ type: "text", text: WORKSPACE_CONTEXT_MESSAGE }]);
      expect(response.structuredContent).toMatchObject({
        ok: false,
        error: {
          code: "browser_denied",
          message: WORKSPACE_CONTEXT_MESSAGE,
          retryable: false,
        },
      });
    }
  });
});

describe("background public reading", () => {
  const scope = { agentId: "agent-1", workspaceId: "wks_workspace_a" };
  const url = "https://1.1.1.1/";
  test("returns bounded text without opening a browser", async () => {
    const broker = new FakeBrowserBroker();
    const page = await readPublicPage(url, { ...scope, broker }, async () => "한".repeat(12500));
    expect(page).toEqual({ engine: "obscura", text: "한".repeat(12000), truncated: true });
    expect(broker.calls).toEqual([]);
  });
  test.each([
    "http://127.1",
    "http://[::1]",
    "http://192.168.1.1",
    "http://169.254.169.254",
    "https://example.local",
    "https://user:pass@1.1.1.1",
    "https://1.1.1.1/?token=secret",
  ])("rejects %s before either engine", async (input) => {
    const harness = new BrowserToolHarness(undefined, "agent-1", true);
    expect((await harness.execute("browser_read_page", { url: input })).isError).toBe(true);
    expect(harness.broker.calls).toEqual([]);
  });
  test("never retries a denial or cancellation in another browser", async () => {
    const broker = new FakeBrowserBroker();
    const c = new AbortController();
    await expect(
      readPublicPage(url, { ...scope, broker }, async () => {
        throw new Error("denied");
      }),
    ).rejects.toThrow("denied");
    await expect(
      readPublicPage(url, { ...scope, broker, signal: c.signal }, async () => {
        c.abort();
        return "";
      }),
    ).rejects.toThrow();
    expect(broker.calls).toEqual([]);
  });
  test("does not inspect or close shared tabs", async () => {
    const broker = new FakeBrowserBroker(newTabPayload());
    await expect(readPublicPage(url, { ...scope, broker }, async () => undefined)).rejects.toThrow(
      "isolated",
    );
    expect(broker.calls).toHaveLength(1);
  });
  test.each([true, false])(
    "closes only its isolated fallback tab even if snapshot fails (success=%s)",
    async (success) => {
      const browserId = "agent-browser-" + BROWSER_ID;
      const calls: BrowserToolsExecuteInput[] = [];
      const broker = {
        async execute(input: BrowserToolsExecuteInput): Promise<BrowserToolsResponsePayload> {
          calls.push(input);
          if (input.command.command === "close_tab")
            return { requestId: "close", ok: true, result: { command: "close_tab", browserId } };
          if (input.command.command === "snapshot" && !success) throw new Error("snapshot failed");
          const result = input.command.command === "new_tab" ? newTabPayload() : snapshotPayload();
          if (result.result.command === "new_tab" || result.result.command === "snapshot")
            result.result.browserId = browserId;
          return result;
        },
      };
      const page = readPublicPage(url, { ...scope, broker }, async () => "");
      if (success) await expect(page).resolves.toMatchObject({ engine: "chromium" });
      else await expect(page).rejects.toThrow("snapshot failed");
      expect(calls.map((c) => c.command.command)).toEqual(["new_tab", "snapshot", "close_tab"]);
      for (const c of calls) expect(c).toMatchObject({ ...scope, agentBrowserIsolation: true });
      expect(calls[2]?.command.args).toEqual({ browserId });
    },
  );
});

test("reveals the exact isolated reading only to its originating agent without a second request", async () => {
  const extract = vi
    .spyOn(reader, "readPublicPage")
    .mockResolvedValue({ engine: "obscura", text: "<b>원문</b>", truncated: false });
  try {
    const h = new BrowserToolHarness(undefined, "agent-1", true);
    const read = await h.execute("browser_read_page", { url: "https://example.org/path" });
    const { readId } = read.structuredContent as { readId: string };
    const foreign = new BrowserToolHarness(
      { id: "other", cwd: "/repo", workspaceId: "wks_workspace_a" },
      "other",
      true,
    );
    expect((await foreign.execute("browser_read_page", { readId, showBeside: true })).isError).toBe(
      true,
    );
    expect(foreign.broker.calls).toHaveLength(0);
    h.broker.setResponse(newTabPayload());
    await h.execute("browser_read_page", { readId, showBeside: true });
    expect(h.broker.calls[0]).toMatchObject({
      agentBrowserIsolation: true,
      command: { args: { reading: { id: readId, text: "<b>원문</b>", engine: "obscura" } } },
    });
    const next = { readId, purpose: "interactive" };
    expect((await foreign.execute("browser_new_tab", next)).isError).toBe(true);
    for (const extra of [
      { url: "https://wrong.org/" },
      { purpose: "together" },
      { profile: "shared" },
      { browserHostId: "other" },
    ]) {
      expect((await h.execute("browser_new_tab", { ...next, ...extra })).isError).toBe(true);
    }
    expect(foreign.broker.calls).toHaveLength(0);
    await h.execute("browser_new_tab", next);
    expect(h.broker.calls).toHaveLength(2);
    expect(h.broker.calls[1]).toMatchObject({
      agentBrowserIsolation: true,
      command: { command: "new_tab", args: { url: "https://example.org/path" } },
    });
    expect(extract).toHaveBeenCalledOnce();
  } finally {
    extract.mockRestore();
  }
});
