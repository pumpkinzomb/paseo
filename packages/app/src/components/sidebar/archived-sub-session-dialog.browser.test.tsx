import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import HistoryRoute from "@/app/h/[serverId]/history/[agentId]";
import AgentRoute from "@/app/h/[serverId]/agent/[agentId]";
import WorkspaceRoute from "@/app/h/[serverId]/workspace/[workspaceId]/index";
import { useSessionStore } from "@/stores/session-store";
import {
  workspace as workspaceFixture,
  agent as agentFixture,
} from "@/plugins/client-state/fixtures";
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePaneContext } from "@/panels/pane-context";
import { ArchivedSubSessionHistory } from "./archived-sub-session-dialog";

const route = vi.hoisted(() => ({
  params: { serverId: "host", workspaceId: "task", agentId: "child", open: "agent:child" },
  status: "online" as "online" | "offline",
  error: null as string | null,
  probe: vi.fn(),
  refresh: vi.fn(),
  navigate: vi.fn(),
  selection: { serverId: "host", workspaceId: "task" },
  replace: vi.fn(),
  push: vi.fn(),
  prepare: vi.fn(),
}));
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => route.params,
  usePathname: () => "/h/host/workspace/task",
  useRouter: () => ({ replace: route.replace, push: route.push, canGoBack: () => false }),
}));
vi.mock("expo-router/react-navigation", () => ({ useNavigation: () => ({ setParams: vi.fn() }) }));
vi.mock("@/hooks/use-directory-demand", () => ({ useDirectoryDemand: () => {} }));
vi.mock("@/stores/session-store-hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/session-store-hooks")>()),
  useWorkspaceExists: () => true,
}));
vi.mock("@/components/host-route-bootstrap-boundary", () => ({
  HostRouteBootstrapBoundary: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/screens/workspace/workspace-screen", () => ({ WorkspaceScreen: route.prepare }));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    prepareAgentRoute: route.prepare,
    runProbeCycleNow: route.probe,
    refreshDirectories: route.refresh,
    getSnapshot: () => ({ connectionStatus: route.status }),
  }),
  useHostRuntimeSnapshot: () => ({
    connectionStatus: route.status,
    agentDirectoryError: route.error,
    lastError: route.error,
    client: { fetchAgent: route.prepare },
  }),
  useHosts: () => [],
  useHostRuntimeClient: () => null,
  useHostRuntimeIsConnected: () => true,
  useHostRegistryLoaded: () => true,
}));
vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: route.navigate }));
vi.mock("@/stores/navigation-active-workspace-store", () => ({
  navigateToWorkspace: route.navigate,
  useActiveWorkspaceSelection: () => route.selection,
}));
const history = vi.hoisted(() => vi.fn());
vi.mock("@/default-assistant/conversation", () => ({ useViewedAssistantSegment: history }));
vi.mock("@/panels/agent-panel", () => ({
  AgentConversationPanel: () => {
    const pane = usePaneContext();
    return (
      <div data-testid="history-panel" data-host={pane.host} data-workspace={pane.workspaceId}>
        {pane.target.kind === "agent" ? pane.target.agentId : "wrong target"}
      </div>
    );
  },
}));
vi.mock("@/components/headers/menu-header", () => ({
  MenuHeader: ({ title, rightContent }: { title: string; rightContent: React.ReactNode }) => (
    <header>
      {title}
      {rightContent}
    </header>
  ),
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: () => "Close" }),
}));
beforeEach(() => {
  vi.stubGlobal("React", React);
  history.mockClear();
  route.status = "online";
  route.error = null;
  route.params.agentId = "child";
  route.params.open = "agent:child";
  route.probe.mockClear();
  route.refresh.mockReset().mockResolvedValue(undefined);
  route.navigate.mockClear();
  route.replace.mockClear();
  route.push.mockClear();
  route.prepare.mockClear();
  useSessionStore.getState().initializeSession("host", null);
  useSessionStore.getState().setHasHydratedWorkspaces("host", true);
  useSessionStore.getState().setWorkspaces("host", new Map());
});
afterEach(cleanup);

it("subscribes directly to archived agent history without requiring its deleted workspace route", () => {
  const close = vi.fn();
  render(
    <ArchivedSubSessionHistory
      serverId="host"
      workspaceId="removed-worktree"
      agentId="child"
      name="Completed child"
      onClose={close}
    />,
  );
  expect(history).toHaveBeenCalledWith("host", "archived-history:child", "child");
  expect(screen.getByTestId("history-panel").getAttribute("data-host")).toBe("sheet");
  expect(screen.getByTestId("history-panel").textContent).toBe("child");
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(close).toHaveBeenCalledTimes(1);
});

const retiredJournal: import("@getpaseo/protocol/messages").WorkspaceTaskFinalization = {
  id: "review",
  phase: "retired",
  workspaceId: "task",
  serverId: "host",
  root: "/synthetic/task",
  rootDevice: 1,
  rootInode: 2,
  branch: "task",
  headSha: "a".repeat(40),
  sourceWorkspaceId: "source",
  repository: "repository",
  evidenceId: "capture",
  appliedRevision: "a".repeat(40),
  ownershipProof: "reviewed-legacy-intent",
  ownershipRevision: "reviewed",
  disposableRoots: [],
  lead: {
    serverId: "host",
    roomWorkspaceId: "parent",
    logicalId: "logical-a",
    anchorAgentId: "lead-a",
  },
  approvedAt: "now",
  updatedAt: "now",
};

function renderRoute(Route: React.ComponentType) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <Route />
    </QueryClientProvider>,
  );
}

it.each([HistoryRoute, AgentRoute, WorkspaceRoute])(
  "replaces a stale retired task URL before any conversation or panel demand",
  async (Route) => {
    useSessionStore.getState().setWorkspaces(
      "host",
      new Map([
        ["task", { ...workspaceFixture, id: "task", taskFinalization: retiredJournal }],
        ["parent", { ...workspaceFixture, id: "parent" }],
      ]),
    );
    useSessionStore
      .getState()
      .setAgents(
        "host",
        new Map([
          ["child", { ...agentFixture, id: "child", serverId: "host", workspaceId: "task" }],
        ]),
      );
    const view = renderRoute(Route);
    await waitFor(() =>
      expect(route.replace).toHaveBeenCalledWith(expect.stringContaining("/workspace/parent")),
    );
    expect(route.push).not.toHaveBeenCalled();
    expect(route.refresh).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    expect(route.prepare).not.toHaveBeenCalled();
    expect(screen.queryByTestId("history-panel")).toBeNull();
    view.unmount();
    renderRoute(Route);
    await waitFor(() =>
      expect(route.replace).toHaveBeenLastCalledWith(expect.stringContaining("/workspace/parent")),
    );
    expect(route.prepare).not.toHaveBeenCalled();
  },
);

it.each([HistoryRoute, AgentRoute, WorkspaceRoute])(
  "removes cold second-agent task URLs using validated completion inventory",
  async (Route) => {
    route.params.agentId = "second";
    route.params.open = "agent:second";
    const completion = {
      task: retiredJournal,
      scopeRevision: "retired",
      agentIds: ["first", "second"],
      state: "retired" as const,
      attempts: 1,
      nextAttemptAt: "now",
    };
    useSessionStore.getState().setAgents("host", new Map());
    useSessionStore.getState().setWorkspaces(
      "host",
      new Map([
        [
          "parent",
          {
            ...workspaceFixture,
            id: "parent",
            archivedSubSessions: [
              {
                workspaceId: "task",
                name: "Task",
                archivedAt: "now",
                agentId: "first",
                taskCompletion: completion,
              },
            ],
          },
        ],
      ]),
    );
    renderRoute(Route);
    await waitFor(() =>
      expect(route.replace).toHaveBeenCalledWith(expect.stringContaining("/workspace/parent")),
    );
    expect(route.refresh).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    expect(route.prepare).not.toHaveBeenCalled();
    expect(screen.queryByTestId("history-panel")).toBeNull();
  },
);

it.each([HistoryRoute, AgentRoute, WorkspaceRoute])(
  "keeps ordinary unhydrated offline and directory-error recovery visible without agent demand",
  async (Route) => {
    useSessionStore.getState().setHasHydratedWorkspaces("host", false);
    route.status = "offline";
    const view = renderRoute(Route);
    expect(screen.getByTestId("agent-route-waiting-for-host")).toBeTruthy();
    expect(route.prepare).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    view.unmount();
    route.status = "online";
    route.error = "Directory hydration failed";
    renderRoute(Route);
    expect(screen.getByTestId("agent-route-lookup-error").textContent).toContain(
      "Directory hydration failed",
    );
    expect(route.prepare).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
  },
);

it.each([HistoryRoute, AgentRoute, WorkspaceRoute])(
  "Retry refreshes failed workspace-only membership on a healthy socket then enters the normal route",
  async (Route) => {
    useSessionStore.getState().setHasHydratedWorkspaces("host", false);
    route.status = "online";
    route.error = null;
    route.params.open = "";
    route.refresh.mockRejectedValueOnce(new Error("Workspace directory read failed"));
    route.refresh.mockImplementationOnce(async () => {
      useSessionStore
        .getState()
        .setWorkspaces(
          "host",
          new Map([["task", { ...workspaceFixture, id: "task", workspacePurpose: "preparation" }]]),
        );
      useSessionStore
        .getState()
        .setAgents(
          "host",
          new Map([
            ["child", { ...agentFixture, id: "child", workspaceId: "task", serverId: "host" }],
          ]),
        );
      useSessionStore.getState().setHasHydratedWorkspaces("host", true);
    });
    await useWorkspaceLayoutStore.persist.rehydrate();
    renderRoute(Route);
    await waitFor(() =>
      expect(screen.getByTestId("agent-route-lookup-error").textContent).toContain(
        "Workspace directory read failed",
      ),
    );
    expect(route.refresh).toHaveBeenCalledTimes(1);
    expect(route.prepare).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("agent-route-lookup-error").querySelector("button")!);
    await waitFor(() => expect(route.refresh).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId("agent-route-lookup-error")).toBeNull());
    expect(route.probe).not.toHaveBeenCalled();
    if (Route === HistoryRoute)
      await waitFor(() => expect(screen.getByTestId("history-panel")).toBeTruthy());
    else if (Route === AgentRoute) await waitFor(() => expect(route.navigate).toHaveBeenCalled());
    else await waitFor(() => expect(route.prepare).toHaveBeenCalled());
  },
);

it("offline Retry probes first and refreshes membership only after that host reconnects", async () => {
  useSessionStore.getState().setHasHydratedWorkspaces("host", false);
  route.status = "offline";
  route.params.open = "";
  route.probe.mockResolvedValueOnce(undefined);
  renderRoute(HistoryRoute);
  fireEvent.click(screen.getByTestId("agent-route-waiting-for-host").querySelector("button")!);
  await waitFor(() => expect(route.probe).toHaveBeenCalledTimes(1));
  expect(route.refresh).not.toHaveBeenCalled();
  expect(history).not.toHaveBeenCalled();
  expect(route.prepare).not.toHaveBeenCalled();
  route.probe.mockImplementationOnce(async () => {
    route.status = "online";
  });
  route.refresh.mockImplementationOnce(async () => {
    useSessionStore
      .getState()
      .setWorkspaces(
        "host",
        new Map([["task", { ...workspaceFixture, id: "task", workspacePurpose: "preparation" }]]),
      );
    useSessionStore
      .getState()
      .setAgents(
        "host",
        new Map([
          ["child", { ...agentFixture, id: "child", workspaceId: "task", serverId: "host" }],
        ]),
      );
    useSessionStore.getState().setHasHydratedWorkspaces("host", true);
  });
  fireEvent.click(screen.getByTestId("agent-route-waiting-for-host").querySelector("button")!);
  await waitFor(() => expect(route.refresh).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.getByTestId("history-panel")).toBeTruthy());
});
