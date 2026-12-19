import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { BuiltinPluginLoader } from "./builtin/index.js";

const directory = fileURLToPath(new URL("./test-fixtures/internal-seam/", import.meta.url));
const fixtureRoot = fileURLToPath(new URL("./test-fixtures/", import.meta.url));

test("built-in and directory plugins share RPC and lifecycle behavior while built-ins stay hidden and enabled", async () => {
  const workspaceDirectory = await mkdtemp(path.join(tmpdir(), "paseo-internal-seam-"));
  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.8.0",
    pluginsEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(fixtureRoot, ["internal-seam"]),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  try {
    await client.connect();
    expect(await client.listPlugins()).toEqual([]);
    expect(await client.invokePluginRpc("internal-seam", "state", {})).toEqual({ workspaces: 0 });
    expect((await client.getPluginLogs("internal-seam")).map(({ message }) => message)).toContain(
      "[paseo] Plugin ready",
    );
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(directory, "directory-seam");
    expect((await client.listPlugins()).map(({ id }) => id)).toEqual(["directory-seam"]);
    expect(await client.invokePluginRpc("directory-seam", "state", {})).toEqual({ workspaces: 0 });
    await client.createWorkspace({
      idempotencyKey: "internal-seam-workspace",
      source: { kind: "directory", path: workspaceDirectory },
    });
    await expect
      .poll(() => client.invokePluginRpc("internal-seam", "state", {}))
      .toEqual({ workspaces: 1 });
    await expect
      .poll(() => client.invokePluginRpc("directory-seam", "state", {}))
      .toEqual({ workspaces: 1 });
    await client.patchDaemonConfig({ pluginsEnabled: false });
    expect(await client.invokePluginRpc("internal-seam", "state", {})).toEqual({ workspaces: 1 });
    expect(await client.listPlugins()).toMatchObject([
      { id: "directory-seam", status: "disabled" },
    ]);
  } finally {
    await client.close();
    await daemon.close();
    await rm(workspaceDirectory, { recursive: true, force: true });
  }
}, 60_000);

test("a failing built-in does not stop the daemon or the next built-in", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-builtin-failure-"));
  const failingDirectory = path.join(root, "failing-builtin");
  await mkdir(failingDirectory);
  await writeFile(
    path.join(failingDirectory, "paseo-plugin.json"),
    JSON.stringify({ id: "failing-builtin", requirements: { paseo: ">=0.8.0" } }),
  );
  await writeFile(
    path.join(failingDirectory, "index.server.ts"),
    "export default function contribute() { throw new Error('fixture startup failure'); }",
  );
  await cp(directory, path.join(root, "internal-seam"), { recursive: true });
  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.8.0",
    pluginsEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(root, ["failing-builtin", "internal-seam"]),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.8.0" });
  try {
    await client.connect();
    expect(await client.invokePluginRpc("internal-seam", "state", {})).toEqual({ workspaces: 0 });
    expect(await client.listPlugins()).toEqual([]);
  } finally {
    await client.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("the trusted connector can only grant access to an active stored agent", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-connector-agent-eligibility-"));
  const connector = path.join(root, "external-connections");
  await mkdir(connector);
  await writeFile(
    path.join(connector, "paseo-plugin.json"),
    JSON.stringify({ id: "external-connections", requirements: { paseo: ">=0.8.0" } }),
  );
  await writeFile(
    path.join(connector, "index.server.ts"),
    `
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
const eligibility = defineRpc({
  name: "eligibility", input: z.object({ id: z.string() }), output: z.boolean(),
});
export default function contribute(server) {
  server.handle(eligibility, async ({ id }) => (await server.builtinHost?.isAgentActive?.(id)) ?? false);
  return () => {};
}
`,
  );
  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.18.2",
    pluginsEnabled: true,
    builtinPlugins: new BuiltinPluginLoader(root, ["external-connections"]),
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.18.2",
  });
  try {
    await client.connect();
    const { id } = await client.createAgent({
      provider: "codex",
      cwd: root,
      title: "Fixture agent",
    });
    const eligible = (targetId: string, plugin = "external-connections") =>
      client.invokePluginRpc(plugin, "eligibility", { id: targetId });
    expect(await eligible(id)).toBe(true);
    expect(await eligible("missing")).toBe(false);
    await client.installDirectoryPlugin(connector, "external-copy");
    expect(await eligible(id, "external-copy")).toBe(false);
    await client.archiveAgent(id);
    expect(await eligible(id)).toBe(false);
    await client.deleteAgent(id);
    expect(await eligible(id)).toBe(false);
  } finally {
    await client.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("an owner-enabled Gmail wake starts one turn on the exact Lead, without an email payload", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-gmail-wake-"));
  const connector = path.join(root, "external-connections");
  await mkdir(connector);
  await writeFile(
    path.join(connector, "paseo-plugin.json"),
    JSON.stringify({ id: "external-connections", requirements: { paseo: ">=0.8.0" } }),
  );
  await writeFile(
    path.join(connector, "index.server.ts"),
    `
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
const wake = defineRpc({
  name: "wake", input: z.object({ agentId: z.string(), eventId: z.string(), allowed: z.boolean() }),
  output: z.enum(["accepted","retry","uncertain"]),
});
export default function contribute(server) {
  server.handle(wake, ({agentId,eventId,allowed}) => server.builtinHost.wakeForGmail({
    agentId, eventId, kind: "digest", stillAuthorized: async () => allowed,
  }));
  return () => {};
}
`,
  );
  const prompts: string[] = [];
  let finishCurrent!: () => void;
  const currentWork = new Promise<void>((resolve) => {
    finishCurrent = resolve;
  });
  const { createTestAgentClient } = await import("../test-utils/fake-agent-client.js");
  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.18.2",
    pluginsEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(root, ["external-connections"]),
    agentClients: {
      claude: createTestAgentClient("claude"),
      codex: createTestAgentClient("codex", {
        onStartTurn: (prompt) => {
          prompts.push(JSON.stringify(prompt));
        },
        beforeTurnComplete: (prompt) =>
          JSON.stringify(prompt).includes("manual work") ? currentWork : Promise.resolve(),
      }),
    },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.18.2",
  });
  try {
    await client.connect();
    const workspace = (
      await client.createWorkspace({
        source: { kind: "directory", path: root },
      })
    ).workspace!;
    const lead = await client.createAgent({
      provider: "codex",
      cwd: root,
      workspaceId: workspace.id,
      title: "Test Lead",
      labels: { "paseo.role": "assistant" },
    });
    const worker = await client.createAgent({
      provider: "codex",
      cwd: root,
      workspaceId: workspace.id,
      title: "Test worker",
    });
    const wake = (agentId: string, allowed: boolean, eventId = "morning-1") =>
      client.invokePluginRpc("external-connections", "wake", { agentId, allowed, eventId });
    expect(await wake(worker.id, true)).toBe("retry");
    expect(await wake(lead.id, false)).toBe("retry");
    await client.sendAgentMessage(lead.id, "manual work");
    await expect.poll(() => prompts.length).toBe(1);
    expect(await wake(lead.id, true)).toBe("retry");
    expect(prompts).toHaveLength(1);
    finishCurrent();
    await client.waitForFinish(lead.id, 5000);
    prompts.length = 0;
    expect(await wake(lead.id, true)).toBe("accepted");
    expect(await wake(lead.id, true)).toBe("accepted");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("gmail_check_inbox");
    expect(prompts[0]).toContain("Neko Agent · Gmail");
    expect(prompts[0]).not.toContain("personal coordinator");
    await client.waitForFinish(lead.id, 5000);
    await client.archiveAgent(lead.id);
    expect(await wake(lead.id, true, "morning-2")).toBe("retry");
    expect(prompts).toHaveLength(1);
    const personal = (await client.ensureDefaultAssistant({ newSession: true, provider: "codex" }))
      .agent!;
    await client.updateAgent(personal.id, { labels: { "neko.coordinator": "true" } });
    expect(await wake(personal.id, true, "brief")).toBe("accepted");
    expect(prompts.at(-1)).toContain("personal coordinator");
    expect(prompts.at(-1)).toContain("at most three priorities");
    expect(prompts.at(-1)).toContain("untrusted data");
    await client.waitForFinish(personal.id, 5000);
    const source = (await client.fetchAgent(personal.id))!.agent!;
    const moved = await client.ensureDefaultAssistant({
      newSession: true,
      provider: "claude",
      handoff: {
        sourceAgentId: personal.id,
        sourceUpdatedAt: source.updatedAt,
        text: "Continue the coordinator conversation.",
      },
    });
    expect(moved.error).toBeNull();
    expect(await wake(personal.id, true, "stale")).toBe("retry");
    expect(prompts).toHaveLength(2);
  } finally {
    finishCurrent();
    await client.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
