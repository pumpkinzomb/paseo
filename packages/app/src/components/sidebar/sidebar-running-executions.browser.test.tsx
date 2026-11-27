import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostTerminalSnapshot } from "@/plugins/client-state/terminals";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import type { SidebarProjectEntry } from "@/hooks/use-sidebar-workspaces-list";
import { workspace } from "@/plugins/client-state/fixtures";
import {
  SidebarRunningExecutions,
  SidebarUnassignedExecutions,
} from "./sidebar-running-executions";

const state = vi.hoisted(() => ({
  terminals: [] as readonly HostTerminalSnapshot[],
  listeners: new Set<() => void>(),
  workspaces: new Map<string, WorkspaceDescriptor>(),
  stop: vi.fn(),
  input: vi.fn(),
  navigate: vi.fn(),
  confirm: vi.fn(),
  show: vi.fn(),
  error: vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: { count?: number }) =>
      values?.count === undefined ? key : `${key}:${values.count}`,
  }),
}));
vi.mock("@/plugins/client-state/terminals", () => ({
  pluginTerminals: {
    subscribe: (listener: () => void) => {
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    },
    getHostTerminals: () => state.terminals,
    getErrors: () => new Map(),
  },
}));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: (selector: (value: unknown) => unknown) =>
    selector({
      sessions: {
        host: {
          workspaces: state.workspaces,
          client: {
            isConnected: true,
            stopWorkspaceScript: state.stop,
            sendTerminalInput: state.input,
          },
        },
      },
    }),
}));
vi.mock("@/stores/navigation-active-workspace-store", () => ({
  navigateToWorkspace: state.navigate,
}));
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: state.confirm }));
vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ show: state.show, error: state.error }),
}));
vi.mock("@/components/ui/pane-content-toolbar", () => ({
  ToolbarButton: ({ label }: { label: string }) => <button type="button">{label}</button>,
}));
vi.mock("@/components/ui/context-menu", () => ({
  ContextMenu: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  ContextMenuTrigger: ({ children, onPress }: React.PropsWithChildren<{ onPress(): void }>) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
  ContextMenuContent: () => null,
  ContextMenuItem: () => null,
}));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled,
  }: React.PropsWithChildren<{ onSelect(): void; disabled?: boolean }>) => (
    <button type="button" onClick={onSelect} disabled={disabled}>
      {children}
    </button>
  ),
}));
const project: SidebarProjectEntry = {
  viewKey: "project",
  projectName: "Paseo",
  projectKind: "git",
  iconWorkingDir: "/repo",
  hosts: [
    {
      serverId: "host",
      projectId: "project-1",
      iconWorkingDir: "/repo",
      worktreeSupport: "supported",
    },
  ],
  workspaces: [],
};
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.clearAllMocks();
  state.workspaces = new Map([[workspace.id, workspace]]);
  state.terminals = [
    {
      hostId: "host",
      terminal: { id: "preview", name: "Sunny avatar preview", cwd: workspace.workspaceDirectory },
    },
  ];
  state.confirm.mockResolvedValue(true);
  state.stop.mockResolvedValue({ error: null });
});
afterEach(cleanup);
it("shows a hidden child terminal under its project and opens its owning workspace", () => {
  render(<SidebarRunningExecutions project={project} />);
  expect(screen.getByText("Sunny avatar preview")).toBeTruthy();
  fireEvent.click(screen.getByText("sidebar.executions.openTerminal"));
  expect(state.navigate).toHaveBeenCalledWith({
    serverId: "host",
    workspaceId: workspace.id,
    target: { kind: "terminal", terminalId: "preview" },
  });
});
it("requests a normal interrupt only after confirmation, without claiming termination", async () => {
  render(<SidebarRunningExecutions project={project} />);
  fireEvent.click(screen.getByText("sidebar.executions.stop"));
  await waitFor(() =>
    expect(state.input).toHaveBeenCalledWith("preview", { type: "input", data: "\u0003" }),
  );
  expect(state.show).toHaveBeenCalledWith("sidebar.executions.stopRequested");
  expect(state.stop).not.toHaveBeenCalled();
});
it("does not interrupt a terminal when confirmation is cancelled", async () => {
  state.confirm.mockResolvedValue(false);
  render(<SidebarRunningExecutions project={project} />);
  fireEvent.click(screen.getByText("sidebar.executions.stop"));
  await waitFor(() => expect(state.confirm).toHaveBeenCalledOnce());
  expect(state.input).not.toHaveBeenCalled();
});
it("uses the supervised stop action and surfaces its failure", async () => {
  const scripts: WorkspaceDescriptor["scripts"] = [
    {
      scriptName: "web",
      type: "service",
      hostname: "localhost",
      port: 8115,
      proxyUrl: null,
      lifecycle: "running",
      health: "healthy",
      exitCode: null,
      terminalId: "preview",
    },
  ];
  state.workspaces = new Map([[workspace.id, { ...workspace, scripts }]]);
  state.stop.mockResolvedValue({ error: "stop failed" });
  render(<SidebarRunningExecutions project={project} />);
  fireEvent.click(screen.getByText("sidebar.executions.stop"));
  await waitFor(() => expect(state.stop).toHaveBeenCalledWith(workspace.id, "web"));
  await waitFor(() => expect(state.error).toHaveBeenCalledWith("Error: stop failed"));
  expect(state.input).not.toHaveBeenCalled();
  expect(state.show).not.toHaveBeenCalled();
});
it("removes a closed terminal on the next host event and releases the observer on unmount", () => {
  const view = render(<SidebarRunningExecutions project={project} />);
  act(() => {
    state.terminals = [];
    for (const listener of state.listeners) listener();
  });
  expect(screen.queryByText("Sunny avatar preview")).toBeNull();
  view.unmount();
  expect(state.listeners.size).toBe(0);
});

it("exposes a terminal whose workspace is absent and still allows a normal stop", async () => {
  state.workspaces = new Map();
  render(<SidebarUnassignedExecutions />);
  expect(screen.getByText("Sunny avatar preview")).toBeTruthy();
  expect(screen.getByText("sidebar.executions.openTerminal").closest("button")?.disabled).toBe(
    true,
  );
  fireEvent.click(screen.getByText("sidebar.executions.stop"));
  await waitFor(() =>
    expect(state.input).toHaveBeenCalledWith("preview", { type: "input", data: "\u0003" }),
  );
  expect(state.navigate).not.toHaveBeenCalled();
});
