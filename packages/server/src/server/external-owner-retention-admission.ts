import type { AgentManager } from "./agent/agent-manager.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import type { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";
import type { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import type { WorkspaceTaskFinalizationGate } from "./workspace-task-finalization-gate.js";

interface ExternalOwnerIdleInventory {
  liveAgents: number;
  terminals: number;
  services: number;
  setup: boolean;
}

interface ExternalOwnerIdlePorts {
  gate: Pick<WorkspaceTaskFinalizationGate, "enter">;
  /** Must prove existing agents/worker/process inventory, not return an empty default on errors. */
  inventory(workspaceId: string): Promise<ExternalOwnerIdleInventory>;
}

/** No force stop and no automatic process restore. Require an already-idle
 * workspace and fail closed if the exact shared writer admission is unproved.
 * Do not wire until provider/terminal/action ingress all share this fence. */
export function createExternalOwnerIdleRetentionGuard(ports: ExternalOwnerIdlePorts) {
  return async <T>(
    workspaceId: string,
    operation: (assertHeld: () => void) => Promise<T>,
  ): Promise<T> => {
    const gate = ports.gate.enter(workspaceId);
    let active = true;
    try {
      gate.commit();
      const current = await ports.inventory(workspaceId);
      if (
        current.liveAgents !== 0 ||
        current.terminals !== 0 ||
        current.services !== 0 ||
        current.setup !== false
      ) {
        throw Error("Stop the exact task's agents, terminals, services and setup before archiving");
      }
      return await operation(() => {
        if (!active) throw Error("External owner lifecycle admission is no longer held");
        gate.signal.throwIfAborted();
      });
    } finally {
      active = false;
      gate.close();
    }
  };
}

interface DaemonManagedRetentionInventory {
  agents: Pick<AgentManager, "assertWorkspaceRegistrationClosuresConfirmed" | "listAgents">;
  terminals: Pick<TerminalManager, "countRetainedWorkspaceWriters">;
  setup: Pick<WorkspaceSetupRuntime, "isRunning">;
  scripts: Pick<WorkspaceScriptRuntimeStore, "listForWorkspace" | "hasPendingRestoreForWorkspace">;
}

/** Metadata-only park is scoped to managed processes: it never changes Git,
 * files, or independent native editors and makes no assertion about them. */
export async function inspectDaemonManagedExternalOwnerWriters(
  target: { workspaceId: string; worktreeRoot: string },
  native: DaemonManagedRetentionInventory,
): Promise<ExternalOwnerIdleInventory> {
  const { workspaceId, worktreeRoot } = target;
  if (!native.terminals.countRetainedWorkspaceWriters)
    throw Error("Native terminal inventory is incomplete for this workspace");
  native.agents.assertWorkspaceRegistrationClosuresConfirmed(workspaceId);
  const terminals = await native.terminals.countRetainedWorkspaceWriters(workspaceId, worktreeRoot);
  native.agents.assertWorkspaceRegistrationClosuresConfirmed(workspaceId);
  const liveAgents = native.agents
    .listAgents({ includeInternal: true })
    .filter((agent) => agent.workspaceId === workspaceId && agent.lifecycle !== "closed").length;
  const services = native.scripts
    .listForWorkspace(workspaceId)
    .filter((entry) => entry.lifecycle === "running").length;
  return {
    liveAgents,
    terminals,
    setup:
      native.setup.isRunning(workspaceId) ||
      native.scripts.hasPendingRestoreForWorkspace(workspaceId),
    services,
  };
}

/** Stronger operations must separately prove unmanaged writer closure. */
export async function inspectNativeExternalOwnerWriters(
  target: { workspaceId: string; worktreeRoot: string },
  native: DaemonManagedRetentionInventory & {
    attestUnmanagedWritersAbsent?: (workspaceId: string, root: string) => Promise<void>;
  },
): Promise<ExternalOwnerIdleInventory> {
  if (!native.attestUnmanagedWritersAbsent)
    throw Error("Native writer inventory is incomplete for this workspace");
  await native.attestUnmanagedWritersAbsent(target.workspaceId, target.worktreeRoot);
  return inspectDaemonManagedExternalOwnerWriters(target, native);
}
