import { test, expect, vi, onTestFinished as afterDependencyCase } from "vitest";
import { writeFile, readFile, rm, access, mkdir, rename } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { workspaceRegistryFiles } from "../../workspace-registry-storage.js";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AgentSessionConfig } from "../agent-sdk-types.js";
import { createTestAgentClients } from "../../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../../test-utils/paseo-daemon.js";
import { DaemonClient } from "../../test-utils/daemon-client.js";
import { issueTaskDependencyPreparation } from "../../workspace-managed-dependencies.js";
import { FileBackedWorkspaceRegistry } from "../../workspace-registry.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";

async function connectLead(mcp: Client, config: AgentSessionConfig | undefined) {
  const binding = config?.mcpServers?.paseo;
  if (binding?.type !== "http" || !binding.headers?.Authorization)
    throw Error("Missing lead MCP binding");
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(binding.url), {
      requestInit: { headers: binding.headers },
    }),
  );
}

// Actual daemon/worktree operations with fake providers: no model/network billing.
test("canonical and legacy editing children isolate from the selected project while reviews share it", async ({
  onTestFinished,
}) => {
  onTestFinished(() => vi.unstubAllEnvs());
  vi.stubEnv("PASEO_WORKTREE_DEPENDENCY_CONTEXT", undefined);
  const root = await createTempDir("paseo-development-delegation-");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  await writeFile(join(root, "README.md"), "initial");
  await writeFile(
    join(root, "paseo.json"),
    JSON.stringify({
      worktree: {
        setup: [`node -e "require('fs').writeFileSync('project-setup-ran', 'ready')"`],
      },
    }),
  );
  git(root, "add", "README.md", "paseo.json");
  git(root, "commit", "-m", "initial");
  await writeFile(join(root, "unfinished.txt"), "parent-only");
  const launches = new Map<string, AgentSessionConfig>();
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      supportsMcpServers: true,
      beforeCreateSession: async (config) => {
        launches.set(config.cwd, config);
      },
    }),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const mcp = new Client({ name: "development-delegation-test", version: "1" });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await mcp.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    return result.structuredContent;
  };
  try {
    await client.connect();
    const manager = (await client.ensureDefaultAssistant()).agent;
    if (!manager?.workspaceId) throw new Error("Expected manager workspace");
    const serverId = daemon.daemon.getServerId();
    await client.sendMessage(manager.id, "Initialize the fixture lead runtime");
    await connectLead(mcp, launches.get(manager.cwd));
    const workspace = z.object({ workspaceId: z.string() }).parse(
      await call("create_workspace", {
        isolation: "local",
        path: root,
        workspacePurpose: "source",
      }),
    );
    await client.linkDevelopmentSource(manager.workspaceId, workspace.workspaceId);
    const base = {
      title: "Isolated edit",
      provider: "codex/gpt-5.4",
      settings: { modeId: "auto" },
      initialPrompt: "Inspect the assigned directory",
      notifyOnFinish: false,
    };
    const created = z.object({ cwd: z.string(), workspaceId: z.string(), guidance: z.string() });
    const invalid = await mcp.callTool({
      name: "create_agent",
      arguments: {
        ...base,
        workspaceId: workspace.workspaceId,
        settings: { modeId: "not-a-real-mode" },
      },
    });
    expect(invalid.isError).toBe(true);
    expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length).toBe(1);
    const children = await Promise.all([
      call("create_agent", {
        ...base,
        workspaceId: workspace.workspaceId,
        taskKind: "development",
      }),
      call("create_agent", {
        ...base,
        relationship: { kind: "subagent" },
        workspace: { kind: "existing", workspaceId: workspace.workspaceId },
      }),
    ]);
    const [first, second] = children.map((child) => created.parse(child));
    expect(first.cwd).not.toBe(root);
    expect(second.cwd).not.toBe(first.cwd);
    expect(first.workspaceId).not.toBe(workspace.workspaceId);
    expect(git(first.cwd, "branch", "--show-current")).not.toBe(
      git(second.cwd, "branch", "--show-current"),
    );
    expect(git(first.cwd, "rev-parse", "HEAD")).toBe(git(root, "rev-parse", "HEAD"));
    await expect(access(join(first.cwd, "unfinished.txt"))).rejects.toThrow();
    expect(await readFile(join(root, "unfinished.txt"), "utf8")).toBe("parent-only");
    const metadataPath = git(first.cwd, "rev-parse", "--git-path", "paseo/worktree.json");
    const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
    expect(metadata.baseRefName).toBe("main");
    expect(first.guidance).toContain("Review the full candidate SHA");
    // Read the registry produced by the real tool/provisioning boundary.
    const registry = new FileBackedWorkspaceRegistry(
      workspaceRegistryFiles(daemon.paseoHome).filePath,
      createTestLogger(),
    );
    await registry.initialize();
    // Exercise issuance against a separate fixture, leaving the running daemon's registry alone.
    const proofRegistry = new FileBackedWorkspaceRegistry(
      join(daemon.paseoHome, "preparation-proof-workspaces.json"),
      createTestLogger(),
    );
    await proofRegistry.initialize();
    for (const record of await registry.listAll()) await proofRegistry.upsert(record);
    const source = await registry.get(workspace.workspaceId);
    const parent = await registry.get(manager.workspaceId);
    expect(source?.workspacePurpose).toBe("source");
    expect(parent?.developmentSourceIds).toContain(workspace.workspaceId);
    expect(parent?.developmentSourceIdentities?.[workspace.workspaceId]).toBeDefined();
    for (const child of [first, second]) {
      expect(await registry.get(child.workspaceId)).toMatchObject({
        workspacePurpose: "task",
        projectId: source?.projectId,
        parentWorkspaceId: manager.workspaceId,
        creatorAgent: { serverId: serverId, agentId: manager.id },
      });
      await expect
        .poll(
          async () => (await client.fetchWorkspaceSetupStatus(child.workspaceId)).snapshot?.status,
          { timeout: 10000 },
        )
        .toBe("completed");
      const setup = await client.fetchWorkspaceSetupStatus(child.workspaceId);
      expect(setup.snapshot?.error).toBeNull();
      expect(setup.snapshot?.detail.commands).toMatchObject([{ cwd: child.cwd, exitCode: 0 }]);
      expect(await readFile(join(child.cwd, "project-setup-ran"), "utf8")).toBe("ready");
      await expect(access(join(root, "project-setup-ran"))).rejects.toThrow();
      expect((await registry.get(child.workspaceId))?.managedDependencyPreparation).toBeUndefined();
      const preparation = await issueTaskDependencyPreparation(
        proofRegistry,
        serverId,
        child.workspaceId,
      );
      expect(preparation).toMatchObject({
        workspaceId: child.workspaceId,
        sourceWorkspaceId: workspace.workspaceId,
        sourceRoot: root,
        repository: parent?.developmentSourceIdentities?.[workspace.workspaceId],
        state: "issued",
        writerState: "closed",
      });
    }
    const review = created.parse(
      await call("create_agent", {
        ...base,
        workspaceId: workspace.workspaceId,
        taskKind: "read-only",
      }),
    );
    expect(review.cwd).toBe(root);
    expect(review.workspaceId).toBe(workspace.workspaceId);
    expect((await registry.get(review.workspaceId))?.workspacePurpose).toBe("source");
    expect((await registry.get(review.workspaceId))?.managedDependencyPreparation).toBeUndefined();
    // A detached host checkout supplies its exact commit as the context.
    git(root, "checkout", "--detach");
    git(root, "commit", "--allow-empty", "-m", "detached context");
    const detached = created.parse(
      await call("create_agent", { ...base, workspaceId: workspace.workspaceId }),
    );
    expect(detached.cwd).not.toBe(root);
    expect(git(detached.cwd, "rev-parse", "HEAD")).toBe(git(root, "rev-parse", "HEAD"));
    expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length).toBe(4);
  } finally {
    await mcp.close();
    await client.close();
    await daemon.close();
    await removeTempDir(root);
    vi.unstubAllEnvs();
  }
}, 60000);

// Real tool creation, config API, native producer, registry and finalizer. Only the installed
// release authority is a test port; no application is installed or replaced by this fixture.
test.each(
  process.platform === "darwin" && process.arch === "arm64" ? ["manual", "automatic"] : ["manual"],
)(
  "a delegated task uses %s project dependencies and retires after acceptance and apply",
  async (mode) => {
    afterDependencyCase(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
    vi.stubEnv("PASEO_WORKTREE_DEPENDENCY_CONTEXT", undefined);
    const preparationModule = await import("../../project-dependency-setup.js");
    const prepare = preparationModule.prepareRegisteredTaskDependencies;
    vi.spyOn(preparationModule, "prepareRegisteredTaskDependencies").mockImplementation((options) =>
      prepare({
        ...options,
        entry: fileURLToPath(
          new URL("../../../../../../scripts/project-dependency-preparation.mjs", import.meta.url),
        ),
      }),
    );
    const installed = await import("../../installed-update-control.js");
    let applied = "";
    vi.spyOn(installed, "readInstalledAppliedRevision").mockImplementation(async () => applied);
    const directory = await createTempDir("native-task-lifecycle-");
    const source = join(directory, "fixture source with spaces");
    vi.stubEnv("PASEO_RELEASE_REPOSITORY", source);
    await mkdir(source);
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git(source, "init", "-b", "main");
    git(source, "config", "user.name", "Fixture");
    git(source, "config", "user.email", "fixture@example.invalid");
    const fixtureModule = "paseo-e2e-dependency";
    const typecheckFixture = `
    const fs = require('node:fs');
    const path = require('node:path');
    const resolved = require.resolve('${fixtureModule}');
    fs.writeFileSync('typecheck-result', fs.readFileSync(path.join(path.dirname(resolved), 'index.d.ts'), 'utf8'));
  `;
    // Use the same pinned executable as the fixture daemon. A login shell may
    // not expose the test runner's Node on PATH, and a standalone file avoids
    // terminal line editor interpretation of inline JS quoting.
    const typecheckCommand = `${JSON.stringify(process.execPath)} ./fixture-typecheck.cjs`;
    const sourceFiles = {
      "README.md": "retained source\n",
      "fixture-typecheck.cjs": typecheckFixture,
      "package.json": JSON.stringify({ name: "native-fixture", version: "1.0.0", workspaces: [] }),
      "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: {} }),
      ".gitignore": "node_modules/\n.lab/\n/.managed-dependencies.json\n/generated.fixture\n",
      "paseo.json": JSON.stringify({
        scripts: { typecheck: { command: typecheckCommand } },
      }),
    };
    for (const [name, contents] of Object.entries(sourceFiles))
      await writeFile(join(source, name), contents);
    git(source, "add", ".");
    git(source, "commit", "-m", "source");
    const base = git(source, "rev-parse", "HEAD");
    applied = base;
    const releases = join(directory, "releases"),
      donorRoot = join(releases, "fixture");
    await mkdir(join(donorRoot, "node_modules"), { recursive: true });
    for (const [name, contents] of Object.entries(sourceFiles))
      await writeFile(join(donorRoot, name), contents);
    await writeFile(join(donorRoot, "node_modules", "payload"), "dependency");
    await mkdir(join(donorRoot, "node_modules", fixtureModule));
    await writeFile(
      join(donorRoot, "node_modules", fixtureModule, "index.js"),
      "module.exports = 'task dependency';",
    );
    await writeFile(
      join(donorRoot, "node_modules", fixtureModule, "index.d.ts"),
      'export type Prepared = "task";',
    );
    // This older package would otherwise resolve from a parent of the task.
    const ancestorModule = join(directory, "node_modules", fixtureModule);
    await mkdir(ancestorModule, { recursive: true });
    await writeFile(join(ancestorModule, "index.js"), "module.exports = 'stale ancestor';");
    await writeFile(join(ancestorModule, "index.d.ts"), 'export type Prepared = "ancestor";');
    const { scanRelease, manifestDigest } = await import(
      fileURLToPath(new URL("../../../../../../scripts/dev-update-store.mjs", import.meta.url))
    );
    const manifest = {
      schemaVersion: 1,
      id: "fixture",
      sourceRevision: base,
      stateCompatibility: "preserve",
      entries: await scanRelease(donorRoot),
    };
    await writeFile(join(donorRoot, "release.json"), JSON.stringify(manifest));
    const delivered: string[] = [];
    const launchConfigs = new Map<string, AgentSessionConfig>();
    const daemon = await createTestPaseoDaemon({
      daemonVersion: "0.15.16",
      paseoHomeRoot: join(directory, "host"),
      worktreesRoot: join(directory, "tasks"),
      agentClients: createTestAgentClients({
        supportsMcpServers: true,
        beforeCreateSession: async (config) => {
          // Background title sessions can reuse the worker cwd without its MCP binding.
          const binding = config.mcpServers?.paseo;
          if (binding?.type === "http" && binding.headers?.Authorization)
            launchConfigs.set(binding.headers.Authorization, config);
        },
        onStartTurn: (prompt) => {
          const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
          if (text.includes("agent-notification") || text.includes("Inspect assigned task"))
            delivered.push(text);
        },
      }),
    });
    let client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    const agentMcps: Client[] = [];
    const connectAgentMcp = async (url: URL, headers?: Record<string, string>) => {
      const caller = new Client({ name: "agent-owned-setup", version: "1" });
      agentMcps.push(caller);
      await caller.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
      return caller;
    };
    try {
      await client.connect();
      const parent = (await client.ensureDefaultAssistant()).agent;
      if (!parent?.workspaceId) throw Error("Missing parent workspace");
      const room = parent.workspaceId;
      await client.sendMessage(parent.id, "Initialize the fixture lead runtime");
      const requireBoundTransport = async (id: string, cwd: string) => {
        // Workspace setup can finish before the provider starts the worker session.
        const key = () => "Bearer " + daemon.daemon.agentManager.getAgentMcpToken(id);
        await expect.poll(() => launchConfigs.get(key())?.cwd, { timeout: 10000 }).toBe(cwd);
        const binding = launchConfigs.get(key())?.mcpServers?.paseo;
        if (binding?.type !== "http" || !binding.headers?.Authorization)
          throw Error("Expected an agent-scoped MCP bearer");
        return binding;
      };
      const parentMcp = await requireBoundTransport(parent.id, parent.cwd);
      const ownerTools = await connectAgentMcp(new URL(parentMcp.url), parentMcp.headers);
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await ownerTools.callTool({ name, arguments: args });
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        return result.structuredContent;
      };
      const createSource = () =>
        call("create_workspace", {
          isolation: "local",
          path: source,
          workspacePurpose: "source",
        });
      const workspaceSchema = z.object({ workspaceId: z.string(), projectId: z.string() });
      const legacySource = workspaceSchema.parse(await createSource());
      expect(
        (
          await ownerTools.callTool({
            name: "archive_workspace",
            arguments: { workspaceId: legacySource.workspaceId, force: true, keepFiles: true },
          })
        ).isError,
      ).toBe(true);
      expect(
        await call("archive_workspace", { workspaceId: legacySource.workspaceId, keepFiles: true }),
      ).toMatchObject({ removedDirectory: false });
      const registered = workspaceSchema.parse(await createSource());
      expect(registered.workspaceId).not.toBe(legacySource.workspaceId);
      expect(registered.projectId).toBe(legacySource.projectId);
      const records = new FileBackedWorkspaceRegistry(
        workspaceRegistryFiles(daemon.paseoHome).filePath,
        createTestLogger(),
      );
      const sourceRecord = await records.get(registered.workspaceId);
      if (!sourceRecord) throw Error("Missing registered source");
      const { repository } = await import("../../development-review.js");
      await client.linkDevelopmentSource(room, registered.workspaceId);
      const recipe = {
        serverId: daemon.daemon.getServerId(),
        projectId: registered.projectId,
        sourceWorkspaceId: legacySource.workspaceId,
        sourceRoot: source,
        repository: await repository(sourceRecord),
        releases,
        donor: { id: "fixture", digest: manifestDigest(manifest) },
      };
      await client.patchDaemonConfig({ projectDependencyRecipe: null });
      // Local instance fixture for the installed-release port above; no live daemon PID is used.
      await writeFile(
        join(daemon.paseoHome, "paseo.pid"),
        JSON.stringify({
          pid: process.pid,
          startedAt: new Date().toISOString(),
          hostname: "fixture",
          uid: process.getuid?.() ?? 0,
          listen: `127.0.0.1:${daemon.port}`,
        }),
      );
      const review = z.object({ id: z.string() }).parse(
        await call("work_review", {
          action: "prepare",
          brief: {
            goal: "Inspect native task",
            baseline: "Local source",
            references: ["Prior implementation"],
            direction: "Read only",
            criteria: [{ kind: "source", expected: "Verify native workspace registration" }],
          },
        }),
      );
      const createdChild = await ownerTools.callTool({
        name: "create_agent",
        arguments: {
          title: "Native task",
          provider: "codex/gpt-5.4",
          settings: { modeId: "auto" },
          taskKind: "development",
          workspaceId: registered.workspaceId,
          initialPrompt: "Inspect assigned task",
          workReviewId: review.id,
          notifyOnFinish: true,
        },
      });
      expect(createdChild.isError, JSON.stringify(createdChild)).not.toBe(true);
      const child = z
        .object({ agentId: z.string(), workspaceId: z.string(), cwd: z.string() })
        .parse(createdChild.structuredContent);
      await expect
        .poll(
          () =>
            delivered.some(
              (text) =>
                text.includes("Inspect assigned task") &&
                text.includes("Verify native workspace registration"),
            ),
          { timeout: 10000 },
        )
        .toBe(true);
      const afterCreation = new FileBackedWorkspaceRegistry(
        workspaceRegistryFiles(daemon.paseoHome).filePath,
        createTestLogger(),
      );
      expect(await afterCreation.get(child.workspaceId)).toMatchObject({
        parentWorkspaceId: room,
        creatorAgent: { serverId: daemon.daemon.getServerId(), agentId: parent.id },
        cwd: child.cwd,
      });
      await expect
        .poll(async () => (await client.fetchWorkspaceSetupStatus(child.workspaceId)).snapshot, {
          timeout: 10000,
        })
        .toMatchObject({ status: "completed", error: null });
      // Worktree bootstrap completion is separate from a bound dependency receipt.
      await expect(access(join(child.cwd, ".managed-dependencies.json"))).rejects.toThrow();
      await expect(access(join(child.cwd, "legacy-setup-ran"))).rejects.toThrow();
      const resolveFixtureModule = () =>
        execFileSync(
          process.execPath,
          ["-p", `require.resolve(${JSON.stringify(fixtureModule)})`],
          {
            cwd: child.cwd,
            encoding: "utf8",
          },
        ).trim();
      expect(resolveFixtureModule()).toBe(join(ancestorModule, "index.js"));
      const launchMcp = await requireBoundTransport(child.agentId, child.cwd);
      const ownUrl = new URL(launchMcp.url);
      await expect(connectAgentMcp(ownUrl)).rejects.toThrow(/401|Unauthorized/i);
      const forgedUrl = new URL(ownUrl);
      forgedUrl.searchParams.set("callerAgentId", parent.id);
      await expect(connectAgentMcp(forgedUrl, launchMcp.headers)).rejects.toThrow(
        /callerAgentId does not match token/,
      );
      const ambiguousUrl = new URL(forgedUrl);
      ambiguousUrl.searchParams.append("callerAgentId", child.agentId);
      await expect(connectAgentMcp(ambiguousUrl, launchMcp.headers)).rejects.toThrow(
        /callerAgentId does not match token/,
      );
      const own = await connectAgentMcp(ownUrl, launchMcp.headers);
      expect(
        (await own.listTools()).tools.some((tool) => tool.name === "ensure_task_dependencies"),
      ).toBe(true);

      const supervisorSetup = await ownerTools.callTool({
        name: "ensure_task_dependencies",
        arguments: {},
      });
      expect(supervisorSetup.structuredContent).toMatchObject({
        status: "blocked",
        code: "task_scope_unavailable",
        error: expect.stringContaining("assigned worker"),
      });

      if (mode === "automatic") {
        const autoRecipe = await import("../../automatic-project-dependency-recipe.js");
        const automaticDonor = vi
          .spyOn(autoRecipe, "buildAutomaticProjectDependencyRecipe")
          .mockImplementation(async (task) => {
            expect(task.projectId).toBe(registered.projectId);
            expect(task.workspaceId).toBe(child.workspaceId);
            return recipe;
          });
        // No host configuration is needed for the worker's direct request.
        expect(automaticDonor).not.toHaveBeenCalled();
      } else {
        // An explicit per-project opt-out must prevent any implicit automatic setup.
        await client.patchDaemonConfig({
          automaticProjectDependencyDonors: { [registered.projectId]: false },
        });
        const missingRecipe = await own.callTool({
          name: "ensure_task_dependencies",
          arguments: {},
        });
        expect(missingRecipe.structuredContent).toMatchObject({
          status: "blocked",
          code: "recipe_unavailable",
        });
        await client.patchDaemonConfig({
          projectDependencyRecipes: {
            prj_unrelated: {
              ...recipe,
              projectId: "prj_unrelated",
              donor: { id: "unrelated", digest: "b".repeat(64) },
            },
            [registered.projectId]: recipe,
          },
        });
      }
      const foreignArgs = await own.callTool({
        name: "ensure_task_dependencies",
        arguments: { workspaceId: registered.workspaceId },
      });
      expect(foreignArgs.isError).toBe(true);
      await expect(access(join(child.cwd, ".managed-dependencies.json"))).rejects.toThrow();
      // Exercise the real origin MCP, host directory, destination RPC, registry and disk setup.
      const originBindings = new Map<string, AgentSessionConfig>();
      const origin = await createTestPaseoDaemon({
        agentClients: createTestAgentClients({
          supportsMcpServers: true,
          beforeCreateSession: async (config) => {
            const route = config.mcpServers?.paseo;
            if (route?.type === "http" && route.headers?.Authorization)
              originBindings.set(route.headers.Authorization, config);
          },
        }),
      });
      const remote = new DaemonClient({ url: "ws://127.0.0.1:" + origin.port + "/ws" });
      const { createPaseoApi } = await import("@getpaseo/client");
      const api = createPaseoApi(remote);
      const cross = new Client({ name: "remote-dependencies", version: "1" });
      afterDependencyCase(async () => {
        await cross.close();
        await api.dispose();
        await remote.close();
        await origin.close();
      });
      await remote.connect();
      await api.hosts.add({ connection: "127.0.0.1:" + daemon.port });
      await expect
        .poll(async () => (await api.hosts.list()).hosts[0]?.status, { timeout: 15000 })
        .toBe("online");
      const caller = (await remote.ensureDefaultAssistant()).agent!;
      if (mode === "automatic")
        await remote.updateAgent(caller.id, { labels: { "neko.coordinator": "true" } });
      await remote.sendMessage(caller.id, "Initialize remote manager");
      const config = () =>
        originBindings.get("Bearer " + origin.daemon.agentManager.getAgentMcpToken(caller.id));
      await expect.poll(config, { timeout: 10000 }).toBeDefined();
      await connectLead(cross, config());
      const crossSetup = () =>
        cross.callTool({
          name: "ensure_task_dependencies",
          arguments: { agentId: child.agentId, serverId: daemon.daemon.getServerId() },
        });
      const checkColdTarget = async () => {
        const manager = daemon.daemon.agentManager;
        const original = manager.getAgent.bind(manager);
        const target = original(child.agentId)!;
        for (const cold of [null, { ...target, lifecycle: "closed" as const }]) {
          const spy = vi
            .spyOn(manager, "getAgent")
            .mockImplementation((id) => (id === child.agentId ? cold : original(id)));
          try {
            const result = await crossSetup();
            expect(result.structuredContent, JSON.stringify(result)).toMatchObject({
              status: "ready",
            });
            // Same wire handler used on the destination of a connected-host request.
            expect(
              await client.manageWorkspaceTask({ kind: "dependencies", agentId: child.agentId }),
            ).toMatchObject({ status: "ready" });
            const setup = await ownerTools.callTool({
              name: "ensure_task_dependencies",
              arguments: { agentId: child.agentId },
            });
            expect(setup.structuredContent).toMatchObject({ status: "ready" });
          } finally {
            spy.mockRestore();
          }
        }
      };
      await checkColdTarget();
      const results = await Promise.all([
        own.callTool({ name: "ensure_task_dependencies", arguments: {} }),
        ownerTools.callTool({
          name: "ensure_task_dependencies",
          arguments: { agentId: child.agentId },
        }),
      ]);
      for (const result of results)
        expect(result.structuredContent).toEqual({ status: "ready", code: null, error: null });
      await expect
        .poll(async () => (await client.fetchWorkspaceSetupStatus(child.workspaceId)).snapshot, {
          timeout: 30000,
        })
        .toMatchObject({ status: "completed", error: null });
      await expect(access(join(child.cwd, ".lab-config.json"))).rejects.toThrow();
      await expect(access(join(child.cwd, "legacy-setup-ran"))).rejects.toThrow();
      expect(await readFile(join(child.cwd, "node_modules", "payload"), "utf8")).toBe("dependency");
      expect(resolveFixtureModule()).toBe(
        join(child.cwd, "node_modules", fixtureModule, "index.js"),
      );
      const typecheck = await client.startWorkspaceScript(child.workspaceId, "typecheck");
      expect(typecheck.error).toBeNull();
      expect(typecheck.terminalId).toBeTruthy();
      const typecheckResult = join(child.cwd, "typecheck-result");
      await expect
        .poll(() => readFile(typecheckResult, "utf8").catch(() => null), { timeout: 12000 })
        .toBe('export type Prepared = "task";');
      await rm(typecheckResult);
      // Only the exact disposable terminal we opened may keep this task in use.
      await client.killTerminal(typecheck.terminalId!);
      const preparationSnapshot = async () => {
        const rows = z
          .array(
            z.object({
              workspaceId: z.string(),
              managedDependencyPreparation: z
                .object({
                  preparationId: z.string(),
                  generation: z.number(),
                  state: z.string(),
                  writerState: z.string(),
                  recipeFingerprint: z.string(),
                })
                .optional(),
            }),
          )
          .parse(
            JSON.parse(await readFile(workspaceRegistryFiles(daemon.paseoHome).filePath, "utf8")),
          );
        return rows.find((record) => record.workspaceId === child.workspaceId)
          ?.managedDependencyPreparation;
      };
      const prepared = await preparationSnapshot();
      expect(prepared).toMatchObject({ state: "prepared", writerState: "closed" });
      // A completed native setup must not run again or create a replacement generation.
      expect((await client.runWorkspaceSetup(child.workspaceId)).started).toBe(false);
      await expect
        .poll(async () => (await client.fetchWorkspaceSetupStatus(child.workspaceId)).snapshot, {
          timeout: 10000,
        })
        .toMatchObject({ status: "completed", error: null });
      expect(await preparationSnapshot()).toEqual(prepared);
      await expect(access(join(child.cwd, "legacy-setup-ran"))).rejects.toThrow();

      await expect
        .poll(() => delivered.some((prompt) => prompt.includes(child.agentId)), { timeout: 10000 })
        .toBe(true);
      await origin.daemon.agentManager.setSessionCoordinationRole(caller.id, "worker", () => true);
      expect((await crossSetup()).isError).toBe(true);
      await origin.daemon.agentManager.setSessionCoordinationRole(caller.id, "lead", () => true);
      expect((await crossSetup()).structuredContent).toMatchObject({ status: "ready" });
      expect(
        (await client.getWorkspaceTaskFinalization(child.workspaceId)).completion,
      ).toBeUndefined();
      await access(child.cwd); // A delivered/idle turn is not whole-task acceptance.
      await writeFile(join(child.cwd, "accepted.txt"), "reviewed work\n");
      git(child.cwd, "add", "accepted.txt");
      git(child.cwd, "commit", "-m", "reviewed task");
      const head = git(child.cwd, "rev-parse", "HEAD");
      const childBranch = git(child.cwd, "branch", "--show-current");
      await writeFile(join(child.cwd, "user-note.txt"), "preserve user attachment");
      // A newly delegated worktree must be directly accepted without a separate capture.
      const acceptanceArgs = {
        workspaceId: child.workspaceId,
        headSha: head,
        sourceWorkspaceId: registered.workspaceId,
        declareComplete: true,
      };
      expect(
        (await own.callTool({ name: "complete_task", arguments: acceptanceArgs })).isError,
      ).toBe(true);
      const taskAcceptance = await ownerTools.callTool({
        name: "complete_task",
        arguments: acceptanceArgs,
      });
      expect(taskAcceptance.isError, JSON.stringify(taskAcceptance)).not.toBe(true);
      const accepted = z
        .object({
          completion: z.object({ task: z.object({ id: z.string() }), state: z.literal("pending") }),
        })
        .parse(taskAcceptance.structuredContent);
      await client.close();
      client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
      await client.connect();
      expect(
        (await client.getWorkspaceTaskFinalization(child.workspaceId)).completion?.task.id,
      ).toBe(accepted.completion.task.id);
      await expect
        .poll(
          async () =>
            (await client.getWorkspaceTaskFinalization(child.workspaceId)).completion?.reason,
          { timeout: 15000 },
        )
        .toMatch(/unpublished/);
      expect(await readFile(join(child.cwd, "user-note.txt"), "utf8")).toBe(
        "preserve user attachment",
      );
      const retried = await client.declareWorkspaceTaskComplete(child.workspaceId, head, {
        sourceWorkspaceId: registered.workspaceId,
      });
      expect(retried.completion.task.id).toBe(accepted.completion.task.id);
      // Explicit fixture user disposition preserves the attachment outside the disposable task.
      await writeFile(join(child.cwd, "generated.fixture"), "generated by fixture");
      await rename(join(child.cwd, "user-note.txt"), join(directory, "room-attachment.txt"));
      const inventory = await ownerTools.callTool({
        name: "complete_task",
        arguments: acceptanceArgs,
      });
      expect(inventory.isError, JSON.stringify(inventory)).not.toBe(true);
      const {
        completion: { reviewRequired },
      } = z
        .object({
          completion: z.object({
            reviewRequired: z.object({ snapshot: z.string(), paths: z.array(z.string()) }),
          }),
        })
        .parse(inventory.structuredContent);
      expect(reviewRequired.paths).toEqual(["generated.fixture"]);
      const reviewed = await ownerTools.callTool({
        name: "complete_task",
        arguments: {
          ...acceptanceArgs,
          outputReview: {
            snapshot: reviewRequired.snapshot,
            evidence: "The test regenerates generated.fixture from a constant.",
          },
        },
      });
      expect(reviewed.isError, JSON.stringify(reviewed)).not.toBe(true);

      git(source, "merge", "--ff-only", head);
      await expect
        .poll(
          async () =>
            (await client.getWorkspaceTaskFinalization(child.workspaceId)).completion?.state,
          { timeout: 15000 },
        )
        .toBe("blocked");
      await access(child.cwd);
      applied = head;
      await expect
        .poll(
          async () => {
            const { task, completion } = await client.getWorkspaceTaskFinalization(
              child.workspaceId,
            );
            return task?.phase ?? `completion: ${completion?.state} (${completion?.reason})`;
          },
          { timeout: 30000 },
        )
        .toBe("retired");
      await expect(access(child.cwd)).rejects.toThrow();
      expect(git(source, "branch", "--list", childBranch)).toBe("");
      expect(
        (
          await client.declareWorkspaceTaskComplete(child.workspaceId, head, {
            sourceWorkspaceId: registered.workspaceId,
          })
        ).completion.task.id,
      ).toBe(accepted.completion.task.id);
      expect(await readFile(join(directory, "room-attachment.txt"), "utf8")).toBe(
        "preserve user attachment",
      );
      const scopes = await client.readDevelopmentReview({ workspaceId: room, operation: "list" });
      expect(scopes.scopes?.some((scope) => scope.workspaceId === child.workspaceId)).toBe(false);
      const visible = await client.fetchWorkspaces();
      expect(visible.entries.some((workspace) => workspace.id === child.workspaceId)).toBe(false);
      expect(visible.entries.some((workspace) => workspace.id === registered.workspaceId)).toBe(
        true,
      );

      expect(await readFile(join(source, "README.md"), "utf8")).toBe("retained source\n");
    } finally {
      for (const caller of agentMcps) await caller.close();
      await client.close();
      await daemon.close();
      await removeTempDir(directory);
    }
  },
  90000,
);
