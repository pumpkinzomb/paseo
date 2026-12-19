import { it, expect, vi } from "vitest";
import { mkdtemp, realpath, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { bindManagedServices } from "./retained-workspace-services.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import { releaseWorkspaceServicePortPlan } from "./workspace-service-port-registry.js";
import type { TerminalSession } from "../terminal/terminal.js";

it("reattaches both verified live services after a daemon replacement without rerunning commands", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "managed-service-")));
  const workspaceId = randomUUID();
  try {
    const scripts = {
      live: { type: "service", command: "run live", port: 3170 },
      review: { type: "service", command: "run review", port: 3171 },
    } as const;
    await writeFile(join(home, "paseo.json"), JSON.stringify({ scripts }));
    const terminals = new Map<string, TerminalSession>();
    const exits = new Map<string, (info: { exitCode: number }) => void>();
    const options = {
      home,
      terminalManager: { getTerminal: (id: string) => terminals.get(id) },
      resolveTrustedWorkspace: async () => ({ cwd: home, projectId: "project" }),
      onUnavailable: vi.fn(),
      verifyListener: vi.fn(async () => true),
    };
    const old = new WorkspaceScriptRuntimeStore();
    await bindManagedServices({ ...options, runtime: old });
    for (const [scriptName, config] of Object.entries(scripts)) {
      const id = randomUUID();
      const terminal = {
        id,
        workspaceId,
        cwd: home,
        createdAt: new Date().toISOString(),
        programIdentity: { pid: config.port, startedAt: "test" },
        getExitInfo: () => null,
        onExit: (cb: (info: { exitCode: number }) => void) => {
          exits.set(scriptName, cb);
          return () => {};
        },
      } as unknown as TerminalSession;
      terminals.set(id, terminal);
      await old.retainService!({
        terminal,
        scriptName,
        workspaceId,
        config,
        branchName: null,
        port: config.port,
      });
    }
    const runtime = new WorkspaceScriptRuntimeStore();
    await bindManagedServices({ ...options, runtime });
    expect(options.onUnavailable.mock.calls).toEqual([]);
    for (const [scriptName, config] of Object.entries(scripts))
      expect(runtime.get({ workspaceId, scriptName })).toMatchObject({
        port: config.port,
        lifecycle: "running",
      });
    exits.get("live")!({ exitCode: 0 });
    expect(runtime.isRunning({ workspaceId, scriptName: "live" })).toBe(false);
    await writeFile(
      join(home, "paseo.json"),
      JSON.stringify({ scripts: { review: { ...scripts.review, command: "different" } } }),
    );
    const changed = new WorkspaceScriptRuntimeStore();
    await bindManagedServices({ ...options, runtime: changed });
    expect(changed.isRunning({ workspaceId, scriptName: "review" })).toBe(false);
  } finally {
    releaseWorkspaceServicePortPlan(workspaceId);
    await rm(home, { recursive: true, force: true });
  }
});
