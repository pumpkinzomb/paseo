import type { HostTerminalSnapshot } from "@/plugins/client-state/terminals";
import type { WorkspaceDescriptor } from "@/stores/session-store";

export interface ExecutionWorkspace {
  hostId: string;
  workspace: Pick<
    WorkspaceDescriptor,
    "id" | "projectId" | "name" | "title" | "workspaceDirectory" | "scripts"
  >;
}

export interface RunningExecution {
  key: string;
  hostId: string;
  workspaceId: string | null;
  workspaceName: string;
  title: string;
  terminalId: string | null;
  scriptName: string | null;
  kind: "service" | "script" | "terminal";
  url: string | null;
}

// Legacy terminals have no workspace ID. Only an exact, unambiguous directory match
// can assign them; a path prefix would cross task/workspace ownership boundaries.
export function collectRunningExecutions(
  workspaces: readonly ExecutionWorkspace[],
  terminals: readonly HostTerminalSnapshot[],
): RunningExecution[] {
  const items: RunningExecution[] = [];
  const scriptTerminals = new Set<string>();
  for (const { hostId, workspace } of workspaces) {
    for (const script of workspace.scripts) {
      if (script.lifecycle !== "running") continue;
      if (script.terminalId) scriptTerminals.add(`${hostId}:${script.terminalId}`);
      items.push({
        key: `${hostId}:${workspace.id}:script:${script.scriptName}`,
        hostId,
        workspaceId: workspace.id,
        workspaceName: workspace.title || workspace.name,
        title: script.scriptName,
        terminalId: script.terminalId,
        scriptName: script.scriptName,
        kind: script.type ?? "service",
        url: script.proxyUrl ?? script.publicProxyUrl ?? script.localProxyUrl ?? null,
      });
    }
  }
  for (const { hostId, terminal } of terminals) {
    if (scriptTerminals.has(`${hostId}:${terminal.id}`)) continue;
    const matches = workspaces.filter((entry) => {
      if (entry.hostId !== hostId) return false;
      if (terminal.workspaceId) return entry.workspace.id === terminal.workspaceId;
      return terminal.cwd === entry.workspace.workspaceDirectory;
    });
    if (matches.length !== 1) continue;
    const { workspace } = matches[0];
    items.push({
      key: `${hostId}:terminal:${terminal.id}`,
      hostId,
      workspaceId: workspace.id,
      workspaceName: workspace.title || workspace.name,
      title: terminal.title || terminal.name,
      terminalId: terminal.id,
      scriptName: null,
      kind: "terminal",
      url: null,
    });
  }
  return items.sort((a, b) => a.key.localeCompare(b.key));
}

export function collectUnassignedExecutions(
  workspaces: readonly ExecutionWorkspace[],
  terminals: readonly HostTerminalSnapshot[],
): RunningExecution[] {
  const assigned = new Set(
    collectRunningExecutions(workspaces, terminals).map(
      (item) => `${item.hostId}:${item.terminalId}`,
    ),
  );
  return terminals
    .filter(({ hostId, terminal }) => !assigned.has(`${hostId}:${terminal.id}`))
    .map(({ hostId, terminal }) => ({
      key: `${hostId}:terminal:${terminal.id}`,
      hostId,
      workspaceId: null,
      workspaceName: terminal.cwd || hostId,
      title: terminal.title || terminal.name,
      terminalId: terminal.id,
      scriptName: null,
      kind: "terminal",
      url: null,
    }));
}
