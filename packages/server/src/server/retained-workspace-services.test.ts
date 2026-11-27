import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { TerminalSession } from "../terminal/terminal.js";
import {
  createRetainedWorkspaceServices,
  createWorkspaceServiceRestartCheckpoint,
  restartCheckpointedWorkspaceServices,
  restoreRetainedWorkspaceServices,
  retainedServiceConfiguration,
  type RetainedWorkspaceService,
} from "./retained-workspace-services.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import { releaseWorkspaceServicePortPlan } from "./workspace-service-port-registry.js";

async function fixture() {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), "service-retention-")));
  const workspaceId = randomUUID();
  onTestFinished(async () => {
    releaseWorkspaceServicePortPlan(workspaceId);
    await rm(tmp, { recursive: true, force: true });
  });
  const config = { type: "service", command: "node example.mjs" } as const;
  const configPath = path.join(tmp, "paseo.json");
  await writeFile(configPath, JSON.stringify({ scripts: { dev: config } }));
  const receipts = createRetainedWorkspaceServices(tmp);
  const receipt: RetainedWorkspaceService = {
    version: 1,
    workspaceId,
    projectId: "project",
    cwd: tmp,
    scriptName: "dev",
    configuration: retainedServiceConfiguration(config),
    projectSlug: "fixture",
    branchName: "develop",
    publicBaseUrl: null,
    port: 41000 + Math.floor(Math.random() * 10000),
    terminalId: randomUUID(),
    terminalCreatedAt: new Date().toISOString(),
    terminalProgram: { pid: 12345, startedAt: "Fri Nov 21 12:00:00 2026" },
  };
  await receipts.remember(receipt);
  let onExit: Parameters<TerminalSession["onExit"]>[0] | undefined;
  const terminal = {
    id: receipt.terminalId,
    cwd: tmp,
    workspaceId,
    createdAt: receipt.terminalCreatedAt,
    programIdentity: receipt.terminalProgram,
    getExitInfo: () => null,
    onExit: vi.fn((fn: NonNullable<typeof onExit>) => {
      onExit = fn;
      return () => {};
    }),
    send: vi.fn(),
  } as unknown as TerminalSession;
  const options = {
    receipts,
    terminalManager: {
      getTerminal: vi.fn((id: string) => (id === terminal.id ? terminal : undefined)),
    },
    resolveTrustedWorkspace: vi.fn(async () => ({ cwd: tmp, projectId: "project" })),
    currentPublicBaseUrl: null,
    serviceProxy: { registerWorkspaceService: vi.fn(), removeWorkspaceService: vi.fn() },
    runtime: new WorkspaceScriptRuntimeStore(receipts),
    verifyListener: vi.fn(async () => true),
    onUnavailable: vi.fn(),
  };
  return {
    options,
    receipt,
    terminal,
    configPath,
    exit: () => onExit?.({ exitCode: 0, signal: null, lastOutputLines: [] }),
  };
}

it("restores only the same registered script, terminal, process birth and port without execution", async () => {
  const f = await fixture();
  await restoreRetainedWorkspaceServices(f.options);
  expect(f.options.runtime.listForWorkspace(f.receipt.workspaceId)).toMatchObject([
    { lifecycle: "running", terminalId: f.receipt.terminalId },
  ]);
  expect(f.options.serviceProxy.registerWorkspaceService).toHaveBeenCalledExactlyOnceWith({
    workspaceId: f.receipt.workspaceId,
    scriptName: "dev",
    port: f.receipt.port,
    projectSlug: "fixture",
    branchName: "develop",
    publicBaseUrl: null,
  });
  expect(f.terminal.send).not.toHaveBeenCalled();
  await expect(f.options.receipts.assertAvailable(f.receipt.workspaceId, "dev")).rejects.toThrow(
    "previous retained service",
  );
  f.exit();
  expect(f.options.serviceProxy.removeWorkspaceService).toHaveBeenCalledOnce();
  await vi.waitFor(async () => expect(await f.options.receipts.entries()).toEqual([]));
});

it.each([
  "changed script",
  "foreign listener",
  "changed birth",
  "other workspace",
  "archived",
  "missing worker",
])("does not route or allow duplicate launch for %s", async (kind) => {
  const f = await fixture();
  if (kind === "changed script")
    await writeFile(
      f.configPath,
      JSON.stringify({ scripts: { dev: { type: "service", command: "another" } } }),
    );
  if (kind === "foreign listener") f.options.verifyListener.mockResolvedValue(false);
  if (kind === "changed birth")
    f.options.terminalManager.getTerminal.mockReturnValue({
      ...f.terminal,
      programIdentity: { ...f.receipt.terminalProgram!, startedAt: "changed" },
    });
  if (kind === "other workspace")
    f.options.terminalManager.getTerminal.mockReturnValue({ ...f.terminal, workspaceId: "other" });
  if (kind === "archived")
    f.options.resolveTrustedWorkspace.mockRejectedValue(new Error("Archived"));
  if (kind === "missing worker") f.options.terminalManager.getTerminal.mockReturnValue(undefined);
  await restoreRetainedWorkspaceServices(f.options);
  expect(f.options.onUnavailable).toHaveBeenCalledOnce();
  expect(f.options.serviceProxy.registerWorkspaceService).not.toHaveBeenCalled();
  expect(f.terminal.send).not.toHaveBeenCalled();
  await expect(f.options.receipts.assertAvailable(f.receipt.workspaceId, "dev")).rejects.toThrow(
    "previous retained service",
  );
});

it("never replaces an outstanding private receipt or forgets a different terminal identity", async () => {
  const f = await fixture();
  await expect(
    f.options.receipts.remember({ ...f.receipt, terminalId: randomUUID() }),
  ).rejects.toMatchObject({ code: "EEXIST" });
  await f.options.receipts.forget({ ...f.receipt, terminalId: randomUUID() });
  expect(await f.options.receipts.entries()).toEqual([{ status: "fulfilled", value: f.receipt }]);
});

it("can retire the proven same terminal on exit even when its configuration changed", async () => {
  const f = await fixture();
  await writeFile(f.configPath, JSON.stringify({ scripts: {} }));
  await restoreRetainedWorkspaceServices(f.options);
  expect(f.options.serviceProxy.registerWorkspaceService).not.toHaveBeenCalled();
  await expect(f.options.receipts.assertAvailable(f.receipt.workspaceId, "dev")).rejects.toThrow(
    "previous retained service",
  );
  f.exit();
  await vi.waitFor(async () => expect(await f.options.receipts.entries()).toEqual([]));
  await expect(
    f.options.receipts.assertAvailable(f.receipt.workspaceId, "dev"),
  ).resolves.toBeUndefined();
});

it("reattaches one late listener to the same route without starting any command", async () => {
  const f = await fixture();
  f.options.verifyListener.mockResolvedValueOnce(false);
  await restoreRetainedWorkspaceServices(f.options);
  expect(f.options.verifyListener).toHaveBeenCalledTimes(2);
  expect(f.options.serviceProxy.registerWorkspaceService).toHaveBeenCalledOnce();
  expect(f.terminal.send).not.toHaveBeenCalled();
  expect(f.options.onUnavailable).not.toHaveBeenCalled();
});

it("does not retry adoption when the registered recipe changes after the first probe", async () => {
  const f = await fixture();
  f.options.verifyListener.mockImplementationOnce(async () => {
    await writeFile(f.configPath, JSON.stringify({ scripts: {} }));
    return false;
  });
  await restoreRetainedWorkspaceServices(f.options);
  expect(f.options.verifyListener).toHaveBeenCalledOnce();
  expect(f.options.serviceProxy.registerWorkspaceService).not.toHaveBeenCalled();
  expect(f.terminal.send).not.toHaveBeenCalled();
});

it("does not retry adoption of a terminal known to exit during the proof", async () => {
  const f = await fixture();
  f.options.verifyListener.mockImplementationOnce(async () => {
    f.exit();
    return true;
  });
  await restoreRetainedWorkspaceServices(f.options);
  expect(f.options.verifyListener).toHaveBeenCalledOnce();
  expect(f.options.serviceProxy.registerWorkspaceService).not.toHaveBeenCalled();
  expect(f.terminal.send).not.toHaveBeenCalled();
  await vi.waitFor(async () => expect(await f.options.receipts.entries()).toEqual([]));
});

it.each(["same supervisor", "changed supervisor", "explicit stop", "unhealthy at shutdown"])(
  "claims exactly once on %s",
  async (kind) => {
    const f = await fixture();
    if (kind !== "explicit stop")
      f.options.runtime.set({
        ...f.receipt,
        type: "service",
        lifecycle: "running",
        exitCode: null,
      });
    if (kind === "unhealthy at shutdown") f.options.verifyListener.mockResolvedValue(false);
    const supervisor = { pid: 1234, startedAt: "current supervisor birth" };
    const checkpoint = createWorkspaceServiceRestartCheckpoint(f.receipt.cwd);
    await checkpoint.capture({ ...f.options, supervisor });
    const restored = kind === "changed supervisor" ? { ...supervisor, pid: 1235 } : supervisor;
    expect(await checkpoint.consume(restored)).toEqual(
      kind === "same supervisor" ? [f.receipt] : [],
    );
    expect(await checkpoint.consume(supervisor)).toEqual([]);
  },
);

it.each([
  "gone",
  "survivor",
  "foreign listener",
  "changed config",
  "archived",
  "canceled receipt",
  "replaced receipt",
])("uses only the official launcher on positive restart proof: %s", async (kind) => {
  const f = await fixture();
  if (kind !== "survivor") f.options.terminalManager.getTerminal.mockReturnValue(undefined);
  if (kind === "changed config")
    await writeFile(
      f.configPath,
      JSON.stringify({ scripts: { dev: { type: "service", command: "changed" } } }),
    );
  if (kind === "archived")
    f.options.resolveTrustedWorkspace.mockRejectedValue(new Error("archived"));
  if (kind === "canceled receipt" || kind === "replaced receipt")
    await f.options.receipts.forget(f.receipt);
  if (kind === "replaced receipt")
    await f.options.receipts.remember({ ...f.receipt, port: f.receipt.port + 1 });
  const launch = vi.fn(async () => {});
  await restartCheckpointedWorkspaceServices({
    ...f.options,
    launch,
    services: [f.receipt],
    proveGone: async () => kind !== "foreign listener",
  });
  if (kind === "gone") {
    expect(launch).toHaveBeenCalledExactlyOnceWith(f.receipt);
    expect(await f.options.receipts.entries()).toEqual([]);
  } else {
    expect(launch).not.toHaveBeenCalled();
    expect(await f.options.receipts.entries()).toHaveLength(kind === "canceled receipt" ? 0 : 1);
  }
});

it.each([
  "exact",
  "original worker",
  "expired",
  "unsafe mode",
  "changed digest",
  "changed token",
  "changed original",
  "old revision",
  "new revision",
] as const)(
  "consumes a normal signed installed cross-supervisor checkpoint only for exact finalized authority: %s",
  async (kind) => {
    const f = await fixture();
    f.options.runtime.set({ ...f.receipt, type: "service", lifecycle: "running", exitCode: null });
    const supervisor = { pid: 1234, startedAt: "old supervisor", uid: process.getuid?.() };
    const proof = {
      schemaVersion: 1 as const,
      candidateDigest: "a".repeat(64),
      capability: {
        schemaVersion: 1 as const,
        token: "b".repeat(32),
        oldRevision: "c".repeat(40),
        nextRevision: "d".repeat(40),
        nextVersion: "0.16.17",
        original: {
          ...supervisor,
          uid: process.getuid!(),
          home: f.receipt.cwd,
          serverId: "host",
          listen: "127.0.0.1:6780",
          version: "0.16.16",
        },
      },
    };
    const checkpoint = createWorkspaceServiceRestartCheckpoint(f.receipt.cwd, "installed");
    await checkpoint.capture({ ...f.options, supervisor, installed: proof });
    const settings = createWorkspaceServiceRestartCheckpoint(f.receipt.cwd);
    expect(await settings.consume(supervisor)).toEqual([]);
    expect(await checkpoint.hasPending()).toBe(true);
    const replacement =
      kind === "original worker" ? supervisor : { pid: 5678, startedAt: "new supervisor" };
    const final = structuredClone(proof);
    if (kind === "changed digest") final.candidateDigest = "e".repeat(64);
    if (kind === "changed token") final.capability.token = "f".repeat(32);
    if (kind === "changed original") final.capability.original.pid++;
    if (kind === "old revision") final.capability.oldRevision = "e".repeat(40);
    if (kind === "new revision") final.capability.nextRevision = "e".repeat(40);
    const checkpointPath = path.join(f.receipt.cwd, "managed-services-installed-restart-v1.json");
    if (kind === "expired") {
      const stale = JSON.parse(await readFile(checkpointPath, "utf8"));
      stale.capturedAt -= 6 * 60_000;
      await writeFile(checkpointPath, JSON.stringify(stale));
    }
    if (kind === "unsafe mode") await chmod(checkpointPath, 0o644);
    expect(await checkpoint.peekInstalled(replacement, final)).toEqual(
      kind === "exact" ? [f.receipt] : [],
    );
    expect(await checkpoint.hasPending()).toBe(true);
    expect(await checkpoint.consume(replacement, final)).toEqual(
      kind === "exact" ? [f.receipt] : [],
    );
    expect(await checkpoint.consume(replacement, proof)).toEqual([]);
  },
);
