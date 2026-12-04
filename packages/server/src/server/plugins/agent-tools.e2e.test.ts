import { fileURLToPath } from "node:url";
import { copyFile, cp, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import {
  createTestAgentClient,
  type TestAgentClientOptions,
} from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { importSessionFromPersistence } from "../agent/provider-session-import.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import { serializePaseoToolInputParameters } from "../agent/tools/paseo-tool-serialization.js";
import type {
  AgentClient,
  AgentLaunchContext,
  AgentSessionConfig,
  AgentPromptInput,
} from "../agent/agent-sdk-types.js";

function recordingProvider(native: boolean, callbacks: TestAgentClientOptions = {}) {
  const launches: { config: AgentSessionConfig; context?: AgentLaunchContext }[] = [];
  const turns: { prompt: AgentPromptInput; launchCount: number }[] = [];
  const steers: AgentPromptInput[] = [];
  const events = { interrupts: 0 };
  const inner = createTestAgentClient("codex", {
    ...callbacks,
    supportsMcpServers: callbacks.supportsMcpServers ?? true,
    onStartTurn: (prompt, config) => {
      turns.push({ prompt, launchCount: launches.length });
      callbacks.onStartTurn?.(prompt, config);
    },
    steerActiveTurn: async (prompt) => {
      steers.push(prompt);
      return { status: "accepted" };
    },
    onInterrupt: () => {
      events.interrupts++;
      callbacks.onInterrupt?.();
    },
  });
  const provider: AgentClient = {
    provider: inner.provider,
    capabilities: { ...inner.capabilities, supportsNativePaseoTools: native },
    createSession: async (config, context, options) => {
      launches.push({ config, context });
      return inner.createSession(config, context, options);
    },
    resumeSession: async (handle, config, context, options) => {
      launches.push({ config: config as AgentSessionConfig, context });
      return inner.resumeSession(handle, config, context, options);
    },
    importSession: (input, context) =>
      importSessionFromPersistence({
        provider: "codex",
        request: input,
        context,
        resumeSession: provider.resumeSession.bind(provider),
      }),
    isAvailable: () => inner.isAvailable(),
    fetchCatalog: (options) => inner.fetchCatalog(options),
  };
  return { provider, launches, turns, steers, events };
}

const pluginSource = `
import { z } from "zod";
import { defineAgentTool } from "@getpaseo/plugin/server";
let calls = 0;
const tool = defineAgentTool({
  name: "plugin_echo", description: "Echo for the chosen agent",
  input: z.object({ text: z.string().min(1).refine(value => value !== "forbidden", "Forbidden by plugin").describe("Message") }),
  async execute(input, { agent, paseo, signal }) {
    calls++;
    if (input.text === "throw") throw new Error("handler failed");
    return { text: JSON.stringify({ agent, input, calls, sdk: typeof paseo.agents.ref, aborted: signal.aborted }) };
  },
});
export default function contribute(server) {
  server.addHook("agent.open.before", async ({ request }) => {
    if (request.labels.x !== "y") return;
    return { ...request, env: { ...request.env, OPEN_INFO: JSON.stringify({ title: request.title, labels: request.labels, reason: request.reason }) }, tools: [...request.tools, tool] };
  });
  return () => {};
}
`;

async function setup(
  native = false,
  source = pluginSource,
  policy?: { enabled?: boolean; disabledTools?: string[] },
  providerOptions?: TestAgentClientOptions,
  preparePlugin?: (directory: string) => Promise<void>,
) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-agent-tools-"));
  const recorder = recordingProvider(native, providerOptions);
  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.14.0-beta.1",
    agentClients: { codex: recorder.provider },
    mcpEnabled: true,
    providerOverrides: { codex: { paseoTools: policy } },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.14.0-beta.1",
  });
  const mcps: Client[] = [];
  async function install(id: string, code: string) {
    const pluginDirectory = path.join(directory, id);
    await mkdir(pluginDirectory);
    await preparePlugin?.(pluginDirectory);
    await writeFile(
      path.join(pluginDirectory, "paseo-plugin.json"),
      JSON.stringify({ id, requirements: { paseo: ">=0.14.0-beta.1" } }),
    );
    await writeFile(path.join(pluginDirectory, "index.server.ts"), code);
    await client.installDirectoryPlugin(pluginDirectory);
  }
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  await client.patchDaemonConfig({ pluginsEnabled: true });
  try {
    await install("tools-test", source);
  } catch (error) {
    await client.close();
    await daemon.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    ...recorder,
    daemon,
    client,
    directory,
    install,
    async create(labels: Record<string, string> = {}, inWorkspace = false) {
      let workspaceId: string | undefined;
      if (inWorkspace) {
        const result = await client.createWorkspace({
          source: { kind: "directory", path: directory },
        });
        if (!result.workspace || result.error)
          throw Error(result.error ?? "Workspace fixture missing");
        workspaceId = result.workspace.id;
      }
      return daemon.daemon.agentManager.createAgent(
        { provider: "codex", cwd: directory },
        undefined,
        { labels, workspaceId, initialTitle: "Chosen title" },
      );
    },
    async mcp(agentId?: string) {
      const server = recorder.launches.at(-1)!.config.mcpServers?.paseo;
      let url: string;
      if (agentId) url = `http://127.0.0.1:${daemon.port}/mcp/agents?callerAgentId=${agentId}`;
      else {
        if (server?.type !== "http") throw new Error("Expected HTTP server");
        url = server.url;
      }
      const mcp = new Client({ name: "plugin-tools-test", version: "1" });
      mcps.push(mcp);
      await mcp.connect(new StreamableHTTPClientTransport(new URL(url)));
      return mcp;
    },
    async close() {
      await Promise.all(mcps.map((mcp) => mcp.close()));
      await client.close();
      await daemon.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("session hooks attach tools only to matching agents over MCP, with validated input and caller context", async () => {
  const h = await setup();
  try {
    const a = await h.create({ x: "y" });
    expect(JSON.parse(h.launches.at(-1)!.context!.env!.OPEN_INFO)).toEqual({
      title: "Chosen title",
      labels: { x: "y" },
      reason: "create",
    });
    const mcpA = await h.mcp();
    const listed = (await mcpA.listTools()).tools.find((tool) => tool.name === "plugin_echo");
    expect(listed).toMatchObject({
      name: "plugin_echo",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", minLength: 1, description: "Message" } },
        required: ["text"],
      },
    });
    const b = await h.create();
    const mcpB = await h.mcp();
    expect((await mcpB.listTools()).tools.map((tool) => tool.name)).not.toContain("plugin_echo");
    const invalid = await mcpA.callTool({ name: "plugin_echo", arguments: { text: "" } });
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid)).toContain("text");
    expect(
      await mcpA.callTool({ name: "plugin_echo", arguments: { text: "forbidden" } }),
    ).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Forbidden by plugin") }],
    });
    const result = await mcpA.callTool({ name: "plugin_echo", arguments: { text: "hello" } });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse((result.content as { text: string }[])[0].text)).toMatchObject({
      agent: { id: a.id, cwd: h.directory, title: "Chosen title" },
      input: { text: "hello" },
      calls: 1,
      sdk: "function",
      aborted: false,
    });
    expect(a.id).not.toBe(b.id);
    expect(
      await mcpA.callTool({ name: "plugin_echo", arguments: { text: "throw" } }),
    ).toMatchObject({ isError: true, content: [{ type: "text", text: "handler failed" }] });
    expect(
      (await mcpA.callTool({ name: "plugin_echo", arguments: { text: "still alive" } })).isError,
    ).not.toBe(true);
  } finally {
    await h.close();
  }
}, 60_000);

test("native providers get the same attached schema and execution", async () => {
  const h = await setup(true);
  try {
    const a = await h.create({ x: "y" });
    const catalog = h.launches.at(-1)!.context!.paseoTools!;
    expect(catalog.getTool("plugin_echo")?.description).toBe("Echo for the chosen agent");
    const mcp = await h.mcp(a.id);
    const advertised = (await mcp.listTools()).tools.find((tool) => tool.name === "plugin_echo")!;
    expect(serializePaseoToolInputParameters(catalog.getTool("plugin_echo")!)).toEqual(
      advertised.inputSchema,
    );
    const result = await catalog.executeTool("plugin_echo", { text: "native" });
    expect(JSON.parse(result.content[0].text!)).toMatchObject({
      agent: { id: a.id },
      input: { text: "native" },
    });
  } finally {
    await h.close();
  }
}, 60_000);

test("resume uses the stored title and labels, and close removes the attachment", async () => {
  const h = await setup(true);
  try {
    const a = await h.create({ x: "y" });
    const catalog = h.launches.at(-1)!.context!.paseoTools!;
    const handle = a.persistence!;
    await h.daemon.daemon.agentManager.setTitle(a.id, "Stored title");
    await h.daemon.daemon.agentManager.closeAgent(a.id);
    expect(h.daemon.daemon.agentManager.getPluginTools(a.id)).toEqual([]);
    await expect(catalog.executeTool("plugin_echo", { text: "closed" })).rejects.toThrow(
      "Agent is not live",
    );
    await h.daemon.daemon.agentManager.resumeAgentFromPersistence(handle, a.config, a.id);
    expect(JSON.parse(h.launches.at(-1)!.context!.env!.OPEN_INFO)).toEqual({
      title: "Stored title",
      labels: { x: "y" },
      reason: "resume",
    });
    expect(h.launches.at(-1)!.context!.paseoTools!.getTool("plugin_echo")?.name).toBe(
      "plugin_echo",
    );
  } finally {
    await h.close();
  }
}, 60_000);

test.each([
  {
    name: "Paseo",
    source: pluginSource.replace('name: "plugin_echo"', 'name: "list_agents"'),
    other: false,
    message: /plugin tools-test.*Paseo tool list_agents/,
  },
  {
    name: "another plugin",
    source: pluginSource,
    other: true,
    message: /plugin tools-test.*plugin other-tools/,
  },
  {
    name: "the same plugin",
    source: pluginSource.replace("tools: [...request.tools, tool]", "tools: [tool, tool]"),
    other: false,
    message: /Duplicate agent tool: plugin_echo/,
  },
])(
  "collisions with $name fail only targeted session opens",
  async ({ source, other, message }) => {
    const h = await setup(false, source);
    try {
      if (other) await h.install("other-tools", pluginSource);
      await expect(h.create({ x: "y" })).rejects.toThrow(message);
      expect(h.launches).toHaveLength(0);
      await h.create();
      expect(h.launches).toHaveLength(1);
      expect((await (await h.mcp()).listTools()).tools.map((tool) => tool.name)).not.toContain(
        "plugin_echo",
      );
    } finally {
      await h.close();
    }
  },
  60_000,
);

test("each plugin owns its tool array and callbacks can remove earlier attachments", async () => {
  const source = pluginSource.replace(
    "  return () => {};",
    `
  server.addHook("agent.open.before", async ({ request }) => {
    if (request.labels.x === "y" && request.tools[0]?.name !== "plugin_echo") throw new Error("Lost plugin-local definitions");
    return { ...request, tools: [] };
  });
  return () => {};`,
  );
  const h = await setup(false, source);
  try {
    await h.install(
      "other-tools",
      pluginSource
        .replace('name: "plugin_echo"', 'name: "other_echo"')
        .replace(
          '    if (request.labels.x !== "y") return;',
          '    if (request.tools.length !== 0) throw new Error("Saw another plugin tools");\n    if (request.labels.x !== "y") return;',
        ),
    );
    await h.create({ x: "y" });
    const names = (await (await h.mcp()).listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("other_echo");
    expect(names).not.toContain("plugin_echo");
  } finally {
    await h.close();
  }
}, 60_000);

test("disabled plugins remove tools from existing and new MCP catalogs", async () => {
  const h = await setup();
  try {
    await h.create({ x: "y" });
    const mcp = await h.mcp();
    expect((await mcp.listTools()).tools.map((tool) => tool.name)).toContain("plugin_echo");
    await h.client.patchDaemonConfig({ pluginsEnabled: false });
    expect((await mcp.listTools()).tools.map((tool) => tool.name)).not.toContain("plugin_echo");
    await h.create({ x: "y" });
    expect((await (await h.mcp()).listTools()).tools.map((tool) => tool.name)).not.toContain(
      "plugin_echo",
    );
  } finally {
    await h.close();
  }
}, 60_000);

test.each([false, true])(
  "provider tools disabled gates plugin tools (native=%s)",
  async (native) => {
    const h = await setup(native, pluginSource, { enabled: false });
    try {
      await h.create({ x: "y" });
      expect(h.launches.at(-1)!.context!.paseoTools).toBeUndefined();
      expect(h.launches.at(-1)!.config.mcpServers?.paseo).toBeUndefined();
    } finally {
      await h.close();
    }
  },
  60_000,
);

test("disabledTools filters plugin tool names", async () => {
  const h = await setup(true, pluginSource, { disabledTools: ["plugin_echo"] });
  try {
    await h.create({ x: "y" });
    expect(h.launches.at(-1)!.context!.paseoTools!.getTool("plugin_echo")).toBeUndefined();
  } finally {
    await h.close();
  }
}, 60_000);

const waitingSource = pluginSource
  .replace("import { z }", 'import { writeFile } from "node:fs/promises";\nimport { z }')
  .replace(
    "    calls++;",
    `
    calls++;
    if (input.text === "wait") {
      await writeFile(agent.cwd + "/started", agent.id);
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      await writeFile(agent.cwd + "/aborted", agent.id);
      return { text: "discard this result" };
    }
`,
  );

test("caller cancellation aborts the plugin handler and discards its result", async () => {
  const h = await setup(true, waitingSource);
  try {
    const a = await h.create({ x: "y" });
    const catalog = h.launches.at(-1)!.context!.paseoTools!;
    const controller = new AbortController();
    const call = catalog.executeTool(
      "plugin_echo",
      { text: "wait" },
      { signal: controller.signal },
    );
    const rejected = expect(call).rejects.toThrow("Canceled by caller");
    await expect.poll(() => readFile(path.join(h.directory, "started"), "utf8")).toBe(a.id);
    controller.abort(new Error("Canceled by caller"));
    await rejected;
    await expect.poll(() => readFile(path.join(h.directory, "aborted"), "utf8")).toBe(a.id);
  } finally {
    await h.close();
  }
}, 60_000);

test("a plugin stopping mid-call returns a tool error", async () => {
  const h = await setup(true, waitingSource);
  try {
    const a = await h.create({ x: "y" });
    const call = h.launches
      .at(-1)!
      .context!.paseoTools!.executeTool("plugin_echo", { text: "wait" });
    await expect.poll(() => readFile(path.join(h.directory, "started"), "utf8")).toBe(a.id);
    await h.client.patchDaemonConfig({ pluginsEnabled: false });
    expect(await call).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Plugin stopped") }],
    });
  } finally {
    await h.close();
  }
}, 60_000);

test("history sessions ignore attached tools", async () => {
  const h = await setup(true);
  try {
    const a = await h.create({ x: "y" });
    const handle = a.persistence!;
    await h.client.archiveAgent(a.id);
    await h.daemon.daemon.agentManager.resumeAgentFromPersistence(handle, a.config, a.id);
    expect(h.daemon.daemon.agentManager.getPluginTools(a.id)).toEqual([]);
    expect(h.launches.at(-1)!.context!.paseoTools?.getTool("plugin_echo")).toBeUndefined();
  } finally {
    await h.close();
  }
}, 60_000);

test("disabled plugins attach no tools to a new native session", async () => {
  const h = await setup(true);
  try {
    await h.client.patchDaemonConfig({ pluginsEnabled: false });
    await h.create({ x: "y" });
    expect(h.launches.at(-1)!.context!.paseoTools!.getTool("plugin_echo")).toBeUndefined();
  } finally {
    await h.close();
  }
}, 60_000);

test("structured tool results get model-visible text when text is omitted", async () => {
  const h = await setup(
    true,
    pluginSource.replace(
      "    calls++;",
      '    return { structuredContent: { status: "created" } };',
    ),
  );
  try {
    await h.create({ x: "y" });
    expect(
      await h.launches
        .at(-1)!
        .context!.paseoTools!.executeTool("plugin_echo", { text: "structured" }),
    ).toEqual({
      content: [{ type: "text", text: JSON.stringify({ status: "created" }, null, 2) }],
      structuredContent: { status: "created" },
      isError: undefined,
    });
  } finally {
    await h.close();
  }
}, 60_000);

test("reloading a plugin retires its old attachments before an agent reopens", async () => {
  const h = await setup(true);
  try {
    const a = await h.create({ x: "y" });
    const mcp = await h.mcp(a.id);
    const oldCatalog = h.launches.at(-1)!.context!.paseoTools!;
    expect((await mcp.listTools()).tools.map((tool) => tool.name)).toContain("plugin_echo");
    await h.client.reloadPlugin("tools-test");
    expect((await mcp.listTools()).tools.map((tool) => tool.name)).not.toContain("plugin_echo");
    expect(h.daemon.daemon.agentManager.getPluginTools(a.id)).toEqual([]);
    expect(await oldCatalog.executeTool("plugin_echo", { text: "retired" })).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("not available") }],
    });
  } finally {
    await h.close();
  }
}, 60_000);

test("built-in plugins attach and execute tools while configured plugins are disabled", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-builtin-tools-"));
  const directory = path.join(root, "builtin-tools");
  await mkdir(directory);
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id: "builtin-tools", requirements: { paseo: ">=0.14.0-beta.1" } }),
  );
  await writeFile(path.join(directory, "index.server.ts"), pluginSource);
  const recorder = recordingProvider(true);
  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.14.0-beta.1",
    agentClients: { codex: recorder.provider },
    pluginsEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(root, ["builtin-tools"]),
  });
  try {
    const a = await daemon.daemon.agentManager.createAgent(
      { provider: "codex", cwd: root },
      undefined,
      { labels: { x: "y" } },
    );
    const catalog = recorder.launches.at(-1)!.context!.paseoTools!;
    expect(catalog.getTool("plugin_echo")?.name).toBe("plugin_echo");
    const result = await catalog.executeTool("plugin_echo", { text: "builtin" });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0].text!)).toMatchObject({
      agent: { id: a.id },
      input: { text: "builtin" },
    });
  } finally {
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("a session hook missing tools reports a schema issue", async () => {
  const h = await setup(
    false,
    pluginSource.replace("tools: [...request.tools, tool]", "tools: undefined"),
  );
  try {
    await expect(h.create({ x: "y" })).rejects.toThrow('"tools"');
  } finally {
    await h.close();
  }
}, 60_000);

async function sendAndFinish(h: Awaited<ReturnType<typeof setup>>, agentId: string, text: string) {
  const previous = h.turns.length;
  await h.client.sendMessage(agentId, text, { activeTurnBehavior: "steer" });
  await expect.poll(() => h.turns.length).toBe(previous + 1);
  await expect.poll(() => h.daemon.daemon.agentManager.hasInFlightRun(agentId)).toBe(false);
}

test("an idle agent reopens once before its next prompt after a session-hook plugin reload", async () => {
  const h = await setup();
  try {
    const b = await h.create();
    const mcp = await h.mcp();
    expect((await mcp.listTools()).tools.map((tool) => tool.name)).not.toContain("plugin_echo");
    await writeFile(
      path.join(h.directory, "tools-test", "index.server.ts"),
      pluginSource.replace('    if (request.labels.x !== "y") return;', ""),
    );
    await h.client.reloadPlugin("tools-test");
    expect(h.launches).toHaveLength(1);
    await sendAndFinish(h, b.id, "first prompt");
    expect(h.launches).toHaveLength(2);
    expect(h.turns.map((turn) => turn.launchCount)).toEqual([2]);
    expect((await mcp.listTools()).tools.map((tool) => tool.name)).toContain("plugin_echo");
    await sendAndFinish(h, b.id, "second prompt");
    expect(h.launches).toHaveLength(2);
    expect(h.turns.map((turn) => turn.launchCount)).toEqual([2, 2]);
    expect(h.events.interrupts).toBe(0);
  } finally {
    await h.close();
  }
}, 60_000);

test("a busy agent is steered after plugin reload and reopens only at its next idle prompt", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = await setup(true, pluginSource, undefined, { beforeTurnComplete: async () => blocked });
  try {
    const a = await h.create({ x: "y" });
    await h.client.sendMessage(a.id, "busy prompt", { activeTurnBehavior: "steer" });
    await expect.poll(() => h.daemon.daemon.agentManager.hasInFlightRun(a.id)).toBe(true);
    await expect
      .poll(() => h.daemon.daemon.agentManager.getAgent(a.id)!.activeTurnId)
      .not.toBeNull();
    const turnId = h.daemon.daemon.agentManager.getAgent(a.id)!.activeTurnId;
    await h.client.reloadPlugin("tools-test");
    await h.client.sendMessage(a.id, "steering prompt", { activeTurnBehavior: "steer" });
    expect(h.steers).toHaveLength(1);
    expect(h.launches).toHaveLength(1);
    expect(h.events.interrupts).toBe(0);
    expect(h.daemon.daemon.agentManager.getAgent(a.id)!.activeTurnId).toBe(turnId);
    release();
    await expect.poll(() => h.daemon.daemon.agentManager.hasInFlightRun(a.id)).toBe(false);
    await sendAndFinish(h, a.id, "idle prompt");
    expect(h.launches).toHaveLength(2);
    expect(h.events.interrupts).toBe(0);
    expect(h.launches.at(-1)!.context!.paseoTools!.getTool("plugin_echo")?.name).toBe(
      "plugin_echo",
    );
    await sendAndFinish(h, a.id, "stable prompt");
    expect(h.launches).toHaveLength(2);
  } finally {
    release();
    await h.close();
  }
}, 60_000);

const reloadRpcSource = pluginSource
  .replace("import { z }", 'import { defineRpc } from "@getpaseo/plugin";\nimport { z }')
  .replace(
    "  return () => {};",
    `
  server.handle(defineRpc({ name: "reload_agent", input: z.object({ id: z.string() }), output: z.object({ id: z.string() }) }), async ({ id }, { paseo }) => {
    const agent = paseo.agents.ref(id);
    await agent.refresh();
    await agent.reload();
    return { id: agent.current().id };
  });
  return () => {};
`,
  );

test("a plugin can reload an agent through the SDK and rerun session hooks with reason refresh", async () => {
  const h = await setup(true, reloadRpcSource);
  try {
    const a = await h.create({ x: "y" });
    expect(h.launches).toHaveLength(1);
    expect(await h.client.invokePluginRpc("tools-test", "reload_agent", { id: a.id })).toEqual({
      id: a.id,
    });
    expect(h.launches).toHaveLength(2);
    expect(JSON.parse(h.launches.at(-1)!.context!.env!.OPEN_INFO).reason).toBe("refresh");
    expect(h.launches.at(-1)!.context!.paseoTools!.getTool("plugin_echo")?.name).toBe(
      "plugin_echo",
    );
  } finally {
    await h.close();
  }
}, 60_000);

test("starting and stopping a session-hook plugin each causes one idle reopen", async () => {
  const h = await setup(true);
  try {
    const a = await h.create({ x: "y" });
    await h.install(
      "added-tools",
      pluginSource.replace('name: "plugin_echo"', 'name: "added_echo"'),
    );
    await sendAndFinish(h, a.id, "after start");
    expect(h.launches).toHaveLength(2);
    expect(h.launches.at(-1)!.context!.paseoTools!.getTool("added_echo")?.name).toBe("added_echo");
    await h.client.disablePlugin("added-tools");
    await sendAndFinish(h, a.id, "after stop");
    expect(h.launches).toHaveLength(3);
    expect(h.launches.at(-1)!.context!.paseoTools!.getTool("added_echo")).toBeUndefined();
    await sendAndFinish(h, a.id, "stable after stop");
    expect(h.launches).toHaveLength(3);
    expect(h.events.interrupts).toBe(0);
  } finally {
    await h.close();
  }
}, 60_000);

test("plugins without a session-open hook do not make agent sessions stale", async () => {
  const h = await setup(true);
  try {
    const a = await h.create({ x: "y" });
    await h.install(
      "no-session-hook",
      "export default function contribute(server) { server.on('agent.created', () => {}); return () => {}; }",
    );
    await sendAndFinish(h, a.id, "after unrelated start");
    expect(h.launches).toHaveLength(1);
    await h.client.reloadPlugin("no-session-hook");
    await sendAndFinish(h, a.id, "after unrelated reload");
    expect(h.launches).toHaveLength(1);
    await h.client.disablePlugin("no-session-hook");
    await sendAndFinish(h, a.id, "after unrelated stop");
    expect(h.launches).toHaveLength(1);
  } finally {
    await h.close();
  }
}, 60_000);

test("explicit SDK reload interrupts a running turn before reopening its session", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = await setup(true, reloadRpcSource, undefined, {
    beforeTurnComplete: async () => blocked,
    onInterrupt: () => release(),
  });
  try {
    const a = await h.create({ x: "y" });
    await h.client.sendMessage(a.id, "running before explicit reload", {
      activeTurnBehavior: "steer",
    });
    await expect
      .poll(() => h.daemon.daemon.agentManager.getAgent(a.id)!.activeTurnId)
      .not.toBeNull();
    expect(await h.client.invokePluginRpc("tools-test", "reload_agent", { id: a.id })).toEqual({
      id: a.id,
    });
    expect(h.events.interrupts).toBe(1);
    expect(h.launches).toHaveLength(2);
    expect(JSON.parse(h.launches.at(-1)!.context!.env!.OPEN_INFO).reason).toBe("refresh");
  } finally {
    release();
    await h.close();
  }
}, 60_000);

test("the agent-tools example appends notes only for labeled agents", async () => {
  const h = await setup();
  try {
    await h.client.installDirectoryPlugin(
      fileURLToPath(new URL("../../../../../plugin-examples/agent-tools", import.meta.url)),
    );
    const a = await h.create({ "notes/enabled": "true" });
    const mcpA = await h.mcp(a.id);
    expect((await mcpA.listTools()).tools.map((tool) => tool.name)).toContain(
      "append_workspace_note",
    );
    expect(
      await mcpA.callTool({
        name: "append_workspace_note",
        arguments: { note: "Run the targeted tests before committing." },
      }),
    ).toMatchObject({
      content: [
        { type: "text", text: `Saved note to ${path.join(h.directory, "AGENT_NOTES.md")}` },
      ],
      structuredContent: { path: path.join(h.directory, "AGENT_NOTES.md") },
    });
    expect(await readFile(path.join(h.directory, "AGENT_NOTES.md"), "utf8")).toBe(
      "Run the targeted tests before committing.\n",
    );
    await mcpA.callTool({
      name: "append_workspace_note",
      arguments: { note: "Keep existing notes." },
    });
    expect(await readFile(path.join(h.directory, "AGENT_NOTES.md"), "utf8")).toBe(
      "Run the targeted tests before committing.\nKeep existing notes.\n",
    );
    await h.create();
    const mcpB = await h.mcp();
    expect((await mcpB.listTools()).tools.map((tool) => tool.name)).not.toContain(
      "append_workspace_note",
    );
  } finally {
    await h.close();
  }
}, 60_000);

const companyServer = { type: "http", url: "https://tools.example.com/mcp" } as const;
const mcpSource = `
export default function contribute(server) {
  server.addHook("agent.open.before", async ({ request }) => {
    if (request.provider !== "codex") return;
    return { ...request, mcpServers: { ...request.mcpServers, company: ${JSON.stringify(companyServer)} },
      env: { ...request.env, OPEN_REASON: request.reason } };
  });
  return () => {};
}
`;

test.each([
  { native: false, serverNames: ["paseo", "company"] },
  { native: true, serverNames: ["company"] },
])(
  "session-open MCP servers reach launch but never saved configuration (native=$native)",
  async ({ native, serverNames }) => {
    const h = await setup(native, mcpSource);
    try {
      const a = await h.create();
      expect(h.launches.at(-1)!.config.mcpServers?.company).toEqual(companyServer);
      expect(a.config.mcpServers?.company).toBeUndefined();
      const snapshot = (await h.client.fetchAgent(a.id))!.agent;
      expect(snapshot.id).toBe(a.id);
      expect(JSON.stringify(snapshot)).not.toContain("tools.example.com");
      expect(h.launches.at(-1)!.context!.env!.OPEN_REASON).toBe("create");
      expect(Object.keys(h.launches.at(-1)!.config.mcpServers!)).toEqual(serverNames);
      await h.daemon.daemon.agentManager.closeAgent(a.id);
      const agentFiles = await readdir(path.join(h.daemon.paseoHome, "agents"), {
        recursive: true,
      });
      const recordFile = agentFiles.find((file) => file.endsWith(a.id + ".json"))!;
      const record = await readFile(path.join(h.daemon.paseoHome, "agents", recordFile), "utf8");
      expect(record).not.toContain("tools.example.com");
    } finally {
      await h.close();
    }
  },
  60_000,
);

test("session-open MCP servers are rederived on resume, SDK reload, and provider import", async () => {
  const source = reloadRpcSource
    .replace('    if (request.labels.x !== "y") return;', "")
    .replace(
      "return { ...request, env:",
      `return { ...request, mcpServers: { ...request.mcpServers, company: ${JSON.stringify(companyServer)} }, env:`,
    );
  const h = await setup(true, source);
  try {
    const a = await h.create({ x: "y" });
    const manager = h.daemon.daemon.agentManager;
    await manager.closeAgent(a.id);
    await manager.resumeAgentFromPersistence(a.persistence!, a.config, a.id);
    expect(h.launches.at(-1)!.config.mcpServers?.company).toEqual(companyServer);
    expect(JSON.parse(h.launches.at(-1)!.context!.env!.OPEN_INFO).reason).toBe("resume");
    await h.client.invokePluginRpc("tools-test", "reload_agent", { id: a.id });
    expect(h.launches.at(-1)!.config.mcpServers?.company).toEqual(companyServer);
    expect(JSON.parse(h.launches.at(-1)!.context!.env!.OPEN_INFO).reason).toBe("refresh");
    const imported = await manager.importProviderSession({
      provider: "codex",
      providerHandleId: "imported-session",
      cwd: h.directory,
      workspaceId: "import-workspace",
      labels: { x: "y" },
    });
    expect(h.launches.at(-1)!.config.mcpServers?.company).toEqual(companyServer);
    expect(JSON.parse(h.launches.at(-1)!.context!.env!.OPEN_INFO).reason).toBe("import");
    expect(imported.config.mcpServers?.company).toBeUndefined();
    expect(JSON.stringify(imported.persistence)).not.toContain("tools.example.com");
    expect(manager.getAgent(a.id)!.config.mcpServers?.company).toBeUndefined();
    expect(JSON.stringify(manager.getAgent(a.id)!.persistence)).not.toContain("tools.example.com");
  } finally {
    await h.close();
  }
}, 60_000);

test("installing and disabling an MCP plugin reopens idle sessions before their next prompt", async () => {
  const h = await setup(true, "export default function contribute() { return () => {}; }");
  try {
    const a = await h.create();
    expect(h.launches.at(-1)!.config.mcpServers?.company).toBeUndefined();
    await h.install("company-mcp", mcpSource);
    await sendAndFinish(h, a.id, "after install");
    expect(h.launches).toHaveLength(2);
    expect(h.launches.at(-1)!.config.mcpServers?.company).toEqual(companyServer);
    await h.client.disablePlugin("company-mcp");
    await sendAndFinish(h, a.id, "after disable");
    expect(h.launches).toHaveLength(3);
    expect(h.launches.at(-1)!.config.mcpServers?.company).toBeUndefined();
    await sendAndFinish(h, a.id, "stable");
    expect(h.launches).toHaveLength(3);
    expect(h.events.interrupts).toBe(0);
  } finally {
    await h.close();
  }
}, 60_000);

test("installing and disabling an MCP plugin never interrupts a running turn", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = await setup(
    true,
    "export default function contribute() { return () => {}; }",
    undefined,
    { beforeTurnComplete: async () => blocked },
  );
  try {
    const a = await h.create();
    await h.client.sendMessage(a.id, "busy", { activeTurnBehavior: "steer" });
    const manager = h.daemon.daemon.agentManager;
    await expect.poll(() => manager.getAgent(a.id)!.activeTurnId).not.toBeNull();
    const turn = manager.getAgent(a.id)!.activeTurnId;
    await h.install("company-mcp", mcpSource);
    expect(h.launches).toHaveLength(1);
    expect(manager.getAgent(a.id)!.activeTurnId).toBe(turn);
    await h.client.disablePlugin("company-mcp");
    expect(h.launches).toHaveLength(1);
    expect(manager.getAgent(a.id)!.activeTurnId).toBe(turn);
    expect(h.events.interrupts).toBe(0);
    release();
    await expect.poll(() => manager.hasInFlightRun(a.id)).toBe(false);
    await sendAndFinish(h, a.id, "idle");
    expect(h.launches).toHaveLength(2);
    expect(h.launches.at(-1)!.config.mcpServers?.company).toBeUndefined();
  } finally {
    release();
    await h.close();
  }
}, 60_000);

test.each([
  {
    target: "saved configuration",
    saved: true,
    name: "company",
    other: false,
    error: /company.*plugin tools-test.*agent saved configuration/,
  },
  {
    target: "saved Paseo name",
    saved: true,
    name: "paseo",
    other: false,
    error: /paseo.*plugin tools-test.*agent saved configuration/,
  },
  {
    target: "Paseo internal server",
    saved: false,
    name: "paseo",
    other: false,
    error: /paseo.*plugin tools-test.*Paseo internal MCP server/,
  },
  {
    target: "another plugin with identical config",
    saved: false,
    name: "company",
    other: true,
    error: /Plugin tools-test.*company.*plugin other-mcp/,
  },
])(
  "session-open MCP collisions with $target name both owners",
  async ({ saved, name, other, error }) => {
    const h = await setup(true, mcpSource.replace("company:", name + ":"));
    try {
      if (other) await h.install("other-mcp", mcpSource);
      await expect(
        h.daemon.daemon.agentManager.createAgent(
          {
            provider: "codex",
            cwd: h.directory,
            ...(saved
              ? { mcpServers: { [name]: { type: "http", url: "https://saved.example.com" } } }
              : {}),
          },
          undefined,
          {},
        ),
      ).rejects.toThrow(error);
      expect(h.launches).toHaveLength(0);
    } finally {
      await h.close();
    }
  },
  60_000,
);

test("session-open MCP servers fail on unsupported providers and leave saved config untouched", async () => {
  const h = await setup(false, mcpSource, undefined, { supportsMcpServers: false });
  try {
    await h.client.disablePlugin("tools-test");
    const a = await h.create();
    await h.client.enablePlugin("tools-test");
    await expect(h.daemon.daemon.agentManager.reloadAgentSession(a.id)).rejects.toThrow(
      /does not support MCP servers.*plugin tools-test/,
    );
    expect(a.config.mcpServers?.company).toBeUndefined();
    await expect(h.create()).rejects.toThrow(/does not support MCP servers.*plugin tools-test/);
    const imported = h.daemon.daemon.agentManager.importProviderSession({
      provider: "codex",
      providerHandleId: "unsupported-import",
      cwd: h.directory,
      workspaceId: "import-workspace",
    });
    await expect(imported).rejects.toThrow(/does not support MCP servers.*plugin tools-test/);
  } finally {
    await h.close();
  }
}, 60_000);

test("history opens ignore session-open MCP servers", async () => {
  const h = await setup(true, mcpSource);
  try {
    const a = await h.create();
    await h.client.archiveAgent(a.id);
    await h.install("other-mcp", mcpSource);
    await h.daemon.daemon.agentManager.resumeAgentFromPersistence(a.persistence!, a.config, a.id);
    expect(h.launches.at(-1)!.config.mcpServers?.company).toBeUndefined();
    expect(h.launches.at(-1)!.context!.mcpServers).toBeUndefined();
  } finally {
    await h.close();
  }
}, 60_000);

test("session-open MCP maps are plugin-local and accumulate only across their own callbacks", async () => {
  const h = await setup(true, mcpSource);
  try {
    await h.install(
      "z-extend",
      `
export default function contribute(server) {
  server.addHook("agent.open.before", async ({ request }) => {
    if ("mcpServerOwners" in request) throw new Error("Daemon provenance leaked");
    if (Object.keys(request.mcpServers).length !== 0) throw new Error("Saw another plugin servers");
    return { ...request, mcpServers: { ...request.mcpServers, extra: { type: "stdio", command: "company-tools", args: ["--mcp"], env: { MODE: "agent" } } } };
  });
  server.addHook("agent.open.before", async ({ request }) => {
    if (request.mcpServers.extra.command !== "company-tools") throw new Error("Lost own earlier server");
    return { ...request, mcpServers: { ...request.mcpServers, additional: { type: "http", url: "https://additional.example.com/mcp" } } };
  });
  server.addHook("agent.open.before", async () => undefined);
  return () => {};
}`,
    );
    const a = await h.create();
    expect(h.launches.at(-1)!.config.mcpServers).toEqual({
      company: companyServer,
      extra: { type: "stdio", command: "company-tools", args: ["--mcp"], env: { MODE: "agent" } },
      additional: { type: "http", url: "https://additional.example.com/mcp" },
    });
    const contributedServers = h.launches.at(-1)!.config.mcpServers;
    await h.install(
      "zz-remove",
      `export default function contribute(server) {
  server.addHook("agent.open.before", async ({ request }) => ({ ...request, mcpServers: {} }));
  return () => {};
}`,
    );
    await sendAndFinish(h, a.id, "after removal");
    expect(h.launches.at(-1)!.config.mcpServers).toEqual(contributedServers);
    expect(a.config.mcpServers).toBeUndefined();
  } finally {
    await h.close();
  }
}, 60_000);

test("session-open MCP configs are validated before a provider launches", async () => {
  const h = await setup(
    true,
    mcpSource.replace(JSON.stringify(companyServer), '{ type: "http", url: 42 }'),
  );
  try {
    await expect(h.create()).rejects.toThrow(/Plugin tools-test.*agent.open.before/s);
    expect(h.launches).toHaveLength(0);
  } finally {
    await h.close();
  }
}, 60_000);

test("connected document tool publishes and refreshes a no-login workspace preview", async () => {
  const h = await setup();
  try {
    await h.client.installDirectoryPlugin(
      fileURLToPath(new URL("../../../../../plugins/document-preview", import.meta.url)),
    );
    const agent = await h.create({}, true);
    const mcp = await h.mcp(agent.id);
    expect((await mcp.listTools()).tools.map((tool) => tool.name)).toContain(
      "show_connected_document",
    );
    const input = {
      sourceUrl: "https://docs.google.com/document/d/fixture-document/edit",
      language: "ko",
      title: "연결 문서 테스트",
      text: "연결 도구에서 읽은 테스트 본문",
    };
    const first = await mcp.callTool({ name: "show_connected_document", arguments: input });
    expect(first.isError).not.toBe(true);
    expect(first).toMatchObject({
      structuredContent: {
        title: input.title,
        sourceUrl: input.sourceUrl,
        kind: "connected-document-snapshot",
      },
    });
    const output = await mcp.callTool({ name: "prepare_task_artifacts", arguments: {} });
    expect(output.isError).not.toBe(true);
    const owned = (output.structuredContent as { directory: string }).directory;
    const directory = path.dirname(String((first.structuredContent as { path: string }).path));
    expect(directory).toBe(path.join(owned, ".paseo-document-previews"));
    expect(owned).toContain(path.join(h.directory, ".paseo-task-artifacts"));
    const entries = await readdir(directory);
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    if (!entry) throw new Error("Expected a preview file");
    const file = path.join(directory, entry);
    expect(await readFile(file, "utf8")).toContain(input.text);
    const updated = { ...input, text: "수정 후 다시 읽은 본문" };
    const second = await mcp.callTool({ name: "show_connected_document", arguments: updated });
    expect(second.isError).not.toBe(true);
    expect(second).toMatchObject({ structuredContent: { path: await realpath(file) } });
    expect(await readdir(directory)).toEqual(entries);
    expect(await readFile(file, "utf8")).toContain(updated.text);
    const rejected = await mcp.callTool({
      name: "show_connected_document",
      arguments: {
        ...input,
        sourceUrl: "https://untrusted.example/document/d/fixture-document",
      },
    });
    expect(rejected.isError).toBe(true);
    expect(await readFile(file, "utf8")).toContain(updated.text);
    // Another workspace at the same cwd must not overwrite the first preview.
    const otherAgent = await h.create({}, true);
    const otherMcp = await h.mcp(otherAgent.id);
    const other = await otherMcp.callTool({
      name: "show_connected_document",
      arguments: { ...input, text: "Other workspace" },
    });
    expect(other.isError).not.toBe(true);
    const otherPath = (other.structuredContent as { path: string }).path;
    expect(otherPath).not.toBe(file);
    expect(await readFile(file, "utf8")).toContain(updated.text);
    if (!agent.workspaceId) throw Error("Missing test workspace");
    const removed = await h.client.deleteWorkspaceSessions(agent.workspaceId, [agent.id]);
    expect(removed.error).toBeNull();
    await expect(readFile(file, "utf8")).rejects.toThrow();
    expect(await readFile(otherPath, "utf8")).toContain("Other workspace");
  } finally {
    await h.close();
  }
}, 60_000);

test("rendered file tool publishes original Office bytes through the installed MCP plugin", async () => {
  const h = await setup();
  try {
    const plugin = fileURLToPath(
      new URL("../../../../../plugins/document-preview", import.meta.url),
    );
    await h.client.installDirectoryPlugin(plugin);
    const agent = await h.create({}, true);
    const mcp = await h.mcp(agent.id);
    expect((await mcp.listTools()).tools.map((tool) => tool.name)).toContain("show_rendered_file");
    if (process.platform !== "darwin") return;
    await writeFile(
      path.join(h.directory, "fixture.xlsx"),
      await readFile(path.join(plugin, "test/workbook.xlsx")),
    );
    const live = await mcp.callTool({
      name: "show_rendered_file",
      arguments: {
        title: "Live synthetic workbook",
        format: "xlsx",
        previewMode: "live",
        source: { kind: "workspace-file", path: "fixture.xlsx" },
      },
    });
    expect(live.isError).not.toBe(true);
    const original = await realpath(path.join(h.directory, "fixture.xlsx"));
    expect(live.structuredContent).toMatchObject({
      kind: "live-workbook-preview",
      path: original,
      citation: expect.stringContaining(JSON.stringify(original)),
    });
    expect(await readdir(h.directory)).not.toContain(".paseo-task-artifacts");
    const file = await h.client.readFile(h.directory, "fixture.xlsx");
    const livePreview = await h.client.invokePluginRpc(
      "document-preview",
      "workbook.render",
      file.bytes,
    );
    expect(livePreview).toMatchObject({
      content: {
        kind: "workbook",
        sheets: [expect.objectContaining({ name: "Summary" }), expect.objectContaining({ name: "Detail" })],
      },
    });
    const result = await mcp.callTool({
      name: "show_rendered_file",
      arguments: {
        title: "Synthetic workbook",
        format: "xlsx",
        source: { kind: "workspace-file", path: "fixture.xlsx" },
      },
    });
    expect(result.isError).not.toBe(true);
    expect(result).toMatchObject({
      structuredContent: {
        kind: "rendered-file-preview",
        format: "xlsx",
        sheetCount: 2,
        renderer: "macos-quicklook",
      },
    });
    const previewDirectory = path.dirname(
      String((result.structuredContent as { path: string }).path),
    );
    const files = await readdir(previewDirectory);
    const manifest = files.find((file) => file.endsWith(".paseoview"));
    if (!manifest) throw new Error("Expected rendered manifest");
    const artifact = JSON.parse(await readFile(path.join(previewDirectory, manifest), "utf8"));
    expect(artifact.content.sheets.map((sheet: { name: string }) => sheet.name)).toEqual([
      "Summary",
      "Detail",
    ]);
  } finally {
    await h.close();
  }
}, 60_000);

test("Office Studio tools and app RPCs edit the same observed workspace document", async () => {
  const h = await setup();
  try {
    const plugin = fileURLToPath(new URL("../../../../../plugins/document-preview", import.meta.url));
    await h.client.installDirectoryPlugin(plugin);
    const agent = await h.create({}, true);
    if (!agent.workspaceId) throw Error("Missing test workspace");
    const mcp = await h.mcp(agent.id);
    for (const [kind, edit, extension] of [
      ["workbook", { type: "cells", sheet: 0, cells: { A1: 10, A2: 6, B1: { formula: "=SUM(A1:A2)" } } }, "xlsx"],
      ["document", { type: "paragraph", index: 0, text: "Agent paragraph" }, "docx"],
      ["presentation", { type: "slide", index: 0, title: "Agent slide", body: "Body" }, "pptx"],
    ] as const) {
      const created = await mcp.callTool({
        name: "create_office_studio", arguments: { title: "Paseo studio", kind },
      });
      expect(created.isError, JSON.stringify(created)).not.toBe(true);
      const source = created.structuredContent as { path: string; revision: number; citation: string };
      expect(source.citation).toContain(".paseostudio");
      const first = await h.client.readFile(h.directory, source.path);
      expect(first.kind).toBe("text");
      const observation = vi.fn();
      const watcher = await h.client.subscribeFile({ cwd: h.directory, path: source.path }, observation);
      try {
        const changed = await mcp.callTool({
          name: "edit_office_studio", arguments: { path: source.path, revision: source.revision, edit },
        });
        expect(changed.isError, JSON.stringify(changed)).not.toBe(true);
        await vi.waitFor(() => expect(observation).toHaveBeenCalled(), { timeout: 5000 });
        const read = await mcp.callTool({ name: "read_office_studio", arguments: { path: source.path } });
        expect(read.structuredContent).toMatchObject({ revision: 1, kind, entries: expect.any(Array) });
        if (kind === "workbook") {
          expect(read.structuredContent).toMatchObject({ entries: expect.arrayContaining([
            { address: "B1", value: { formula: "=SUM(A1:A2)" }, calculated: 16 },
          ]) });
        }
        const userEdit = kind === "workbook" ? { type: "cells", sheet: 0, cells: { A1: 4 } } : edit;
        const user = await h.client.invokePluginRpc("document-preview", "studio.apply", {
          workspaceId: agent.workspaceId, path: source.path, revision: 1, edit: userEdit,
        });
        expect(user).toMatchObject({ revision: 2, lastEdit: { actor: "user" } });
        if (kind === "workbook") {
          const reread = await mcp.callTool({ name: "read_office_studio", arguments: { path: source.path } });
          expect(reread.structuredContent).toMatchObject({ revision: 2, entries: expect.arrayContaining([
            { address: "B1", value: { formula: "=SUM(A1:A2)" }, calculated: 10 },
          ]) });
        }
        await expect(h.client.invokePluginRpc("document-preview", "studio.apply", {
          workspaceId: agent.workspaceId, path: source.path, revision: 1, edit,
        })).rejects.toThrow(/revision|changed|conflict/i);
        const output = await h.client.invokePluginRpc("document-preview", "studio.export", {
          workspaceId: agent.workspaceId, path: source.path, revision: 2,
        }) as { path: string };
        expect(output.path.endsWith("." + extension)).toBe(true);
        const exported = await h.client.readFile(h.directory, output.path);
        expect(Buffer.from(exported.bytes).subarray(0, 4).toString("hex")).toBe("504b0304");
      } finally {
        await watcher.unsubscribe();
      }
    }
  } finally {
    await h.close();
  }
}, 60_000);

test("rendered preview MCP retains a separate editable original", async () => {
  const h = await setup();
  try {
    const plugin = fileURLToPath(
      new URL("../../../../../plugins/document-preview", import.meta.url),
    );
    await h.client.installDirectoryPlugin(plugin);
    const agent = await h.create({}, true);
    const mcp = await h.mcp(agent.id);
    const original = await readFile(path.join(plugin, "test/document.docx"));
    await writeFile(path.join(h.directory, "editable.docx"), original);
    await writeFile(path.join(h.directory, "preview.pdf"), "%PDF-1.4\nsynthetic preview fixture");
    const result = await mcp.callTool({
      name: "show_rendered_file",
      arguments: {
        title: "Editable original",
        sourceUrl: "https://docs.google.com/document/d/fixture/edit",
        format: "pdf",
        source: { kind: "workspace-file", path: "preview.pdf" },
        original: { format: "docx", source: { kind: "workspace-file", path: "editable.docx" } },
      },
    });
    expect(result.isError).not.toBe(true);
    expect(result).toMatchObject({ structuredContent: { format: "pdf", downloadFormat: "docx" } });
    const directory = path.dirname(String((result.structuredContent as { path: string }).path));
    const manifest = (await readdir(directory)).find((name) => name.endsWith(".paseoview"));
    if (!manifest) throw Error("Missing artifact");
    const artifact = JSON.parse(await readFile(path.join(directory, manifest), "utf8"));
    expect(artifact.content.kind).toBe("pdf");
    expect(artifact.download.format).toBe("docx");
    expect(await readFile(path.join(directory, artifact.download.asset))).toEqual(original);
  } finally {
    await h.close();
  }
}, 60_000);

test("development daemon calls the actual Gmail inbox MCP tool for current titles and recovery", async () => {
  const root = new URL("../../../../../plugins/external-connections/", import.meta.url);
  const h = await setup(false, `
import { createGmailInbox } from "./server/gmail-inbox.mjs";
import { gmailInboxTool } from "./server/gmail.ts";
const entries = new Map();
let recoveredAttempts = 0;
let olderAttempts = 0;
let currentInboxChecked = false;
const inbox = createGmailInbox({
  store: {
    read: async key => entries.get(key) ?? null,
    write: async (key, value) => entries.set(key, value),
    delete: async key => entries.delete(key),
  },
  getAccessToken: async () => "synthetic-test-token",
  request: async (url, options) => {
    if (url.hostname !== "gmail.googleapis.com" || options.method !== "GET") throw Error("unexpected request");
    const id = url.pathname.split("/").at(-1);
    if (id === "profile") return Response.json({ historyId: "100" });
    if (id === "history") {
      if (!currentInboxChecked) throw Error("did not exercise the current-inbox path");
      return Response.json({ historyId: "101", history: [{
        messagesAdded: ["matching-new", "missing-new"].map(id => ({ message: { id } })),
      }] });
    }
    if (id === "messages") {
      if (url.searchParams.get("labelIds") !== "INBOX") throw Error("not inbox");
      if (url.searchParams.get("maxResults") === "10") {
        const token = url.searchParams.get("pageToken");
        if (!token) return Response.json({ messages: [{ id: "already-seen" }], nextPageToken: "next-fixture-page" });
        if (token !== "next-fixture-page") throw Error("incorrect continuation token");
        return Response.json({ messages: [{ id: "older-visible" }] });
      }
      return Response.json({ messages: [{ id: "matching-new" }, { id: "unrelated" }] });
    }
    if (id === "missing-new" || (id === "matching-new" && recoveredAttempts++ === 0) ||
      (id === "older-visible" && olderAttempts++ === 0))
      return new Response(null, { status: 404 });
    if (id === "already-seen") currentInboxChecked = true;
    if (!["matching-new", "already-seen", "older-visible"].includes(id)) throw Error("out-of-scope mail read");
    if (url.searchParams.get("format") !== "metadata" || url.searchParams.get("fields") !== "payload(headers)")
      throw Error("body access forbidden");
    return Response.json({ payload: { headers: [{ name: "Subject", value: id + " title" }] } });
  },
});
export default function contribute(server) {
  server.addHook("agent.open.before", async ({ request }) => {
    if (request.labels.x !== "y") return;
    await inbox.change(request.agentId, true);
    const tool = gmailInboxTool({
      checkGmail: ({ agentId, signal, kind, previewEvent, source, pageToken }) =>
        inbox.check(agentId, signal, kind, previewEvent, source, pageToken),
    }, id => inbox.allowed(id));
    return { ...request, tools: [...request.tools, tool] };
  });
  return () => {};
}
`, undefined, undefined, async (directory) => {
    await Promise.all(["server", "shared"].map((child) =>
      cp(new URL(child, root), path.join(directory, child), { recursive: true })
    ));
    await Promise.all(["gmail-inbox.mjs", "gmail-wake.mjs", "rest.mjs"].map((file) =>
      copyFile(new URL("google/" + file, root), path.join(directory, "server", file))
    ));
  });
  try {
    await h.create({ x: "y" });
    const mcp = await h.mcp();
    expect((await mcp.listTools()).tools.some((tool) => tool.name === "gmail_check_inbox")).toBe(true);
    const current = await mcp.callTool({
      name: "gmail_check_inbox", arguments: {},
    });
    expect(current.isError).not.toBe(true);
    expect(current.structuredContent).toMatchObject({
      source: "current-inbox",
      nextPageToken: "next-fixture-page",
      counts: { attempted: 1, returned: 1, withSubject: 1, recovered: 0 },
      sample: [{ id: "already-seen", subject: "already-seen title" }],
    });
    const older = await mcp.callTool({
      name: "gmail_check_inbox", arguments: { pageToken: "next-fixture-page" },
    });
    expect(older.isError, JSON.stringify(older.content)).not.toBe(true);
    expect(older.structuredContent).toMatchObject({
      source: "current-inbox", moreInInbox: false, counts: { recovered: 1, withSubject: 1 },
      sample: [{ id: "older-visible", subject: "older-visible title" }],
    });
    expect(await mcp.callTool({
      name: "gmail_check_inbox", arguments: { source: "new-arrivals", pageToken: "next-fixture-page" },
    })).toMatchObject({ isError: true });
    const arrivals = await mcp.callTool({ name: "gmail_check_inbox", arguments: { source: "new-arrivals" } });
    expect(arrivals.isError).not.toBe(true);
    expect(arrivals.structuredContent).toMatchObject({
      source: "new-arrivals",
      counts: { attempted: 2, returned: 1, withSubject: 1, notFound: 1, recovered: 1 },
      sample: [{ id: "matching-new", subject: "matching-new title" }],
    });
    await h.create();
    const unauthorized = await h.mcp();
    expect((await unauthorized.listTools()).tools.some((tool) => tool.name === "gmail_check_inbox")).toBe(false);
  } finally {
    await h.close();
  }
}, 60_000);
