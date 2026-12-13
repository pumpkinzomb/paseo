import { describe, expect, it, vi } from "vitest";
import { createWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store/navigation";
import { resolveNavigateToAgent } from "@/utils/navigate-to-agent/resolve";
import { openInternalLink, type InternalLinkNavigatorDeps } from "./open-internal-link";

function createDeps(): InternalLinkNavigatorDeps {
  return {
    openAgent: vi.fn(),
    openWorkspace: vi.fn(),
    navigateRoute: vi.fn(),
  };
}

describe("openInternalLink", () => {
  it("delegates agent targets to navigateToAgent", () => {
    const deps = createDeps();
    openInternalLink({ kind: "agent", serverId: "srv-1", agentId: "agent-2" }, deps);
    expect(deps.openAgent).toHaveBeenCalledWith({
      serverId: "srv-1",
      agentId: "agent-2",
      retainUntilClosed: true,
    });
    expect(deps.openWorkspace).not.toHaveBeenCalled();
    expect(deps.navigateRoute).not.toHaveBeenCalled();
  });

  it("delegates workspace targets to navigateToWorkspace and decodes b64 workspace IDs", () => {
    const deps = createDeps();
    openInternalLink({ kind: "workspace", serverId: "srv-1", workspaceId: "ws-42" }, deps);
    expect(deps.openWorkspace).toHaveBeenCalledWith({ serverId: "srv-1", workspaceId: "ws-42" });

    openInternalLink(
      { kind: "workspace", serverId: "srv-1", workspaceId: "b64_L3RtcC9yZXBv" },
      deps,
    );
    expect(deps.openWorkspace).toHaveBeenLastCalledWith({
      serverId: "srv-1",
      workspaceId: "/tmp/repo",
    });
  });

  it("navigates static top-level routes directly", () => {
    const deps = createDeps();
    openInternalLink({ kind: "route", route: "/settings/general" }, deps);
    expect(deps.navigateRoute).toHaveBeenCalledWith("/settings/general");
  });
  it("keeps an archived agent from the target host open without pinning or reopening it", () => {
    const store = createWorkspaceLayoutStore(undefined, {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    });
    const ws = "srv-2:ws-1";
    const readAgentNavTarget = vi.fn(() => ({ agentWorkspaceId: "ws-1" }));
    const navigateToRoute = vi.fn();
    const navigateToHostAgent = vi.fn();
    const snapshot = {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      standaloneTerminalIds: [],
    };
    const link = { kind: "agent", serverId: "srv-2", agentId: "archived-agent" } as const;
    const openAgent: InternalLinkNavigatorDeps["openAgent"] = (input) => {
      resolveNavigateToAgent(input, {
        readAgentNavTarget,
        navigateToHostAgent,
        navigateToWorkspace: (request) =>
          navigateToWorkspace(request, {
            getSessionWorkspaces: () => new Map([["ws-1", {} as never]]),
            isWorkspaceLayoutHydrated: () => true,
            deferOpenTab: () => null,
            openTab: (tab) => store.getState().openTab(tab),
            revealTab: () => {},
            revealWorkspace: () => {},
            rememberLastWorkspace: () => {},
            navigateToRoute,
          }),
      });
    };
    store.getState().setLayoutMode("compact");
    openInternalLink(link, { ...createDeps(), openAgent });
    expect(readAgentNavTarget).toHaveBeenCalledWith({
      serverId: "srv-2",
      agentId: "archived-agent",
    });
    expect(navigateToHostAgent).not.toHaveBeenCalled();
    expect(navigateToRoute).toHaveBeenCalledWith("/h/srv-2/workspace/ws-1");
    store.getState().reconcileTabs(ws, snapshot);
    const readTab = () =>
      store
        .getState()
        .getWorkspaceTabs(ws)
        .find(({ target }) => target.kind === "agent");
    expect(readTab()?.target).toEqual({ kind: "agent", agentId: "archived-agent" });
    expect(store.getState().pinnedAgentIdsByWorkspace[ws]).toBeUndefined();
    expect(store.getState().getWorkspaceTabs("srv-1:ws-1")).not.toContainEqual(
      expect.objectContaining({ target: { kind: "agent", agentId: "archived-agent" } }),
    );
    const partialize = store.persist.getOptions().partialize;
    expect(partialize).toBeTypeOf("function");
    expect(partialize?.(store.getState())).not.toHaveProperty("retainedAgentIdsByWorkspace");

    store.getState().closeTab(ws, readTab()!.tabId);
    store.getState().reconcileTabs(ws, snapshot);
    expect(readTab()).toBeUndefined();
    expect(store.getState().retainedAgentIdsByWorkspace[ws]).toBeUndefined();

    openInternalLink(link, { ...createDeps(), openAgent });
    store.getState().reconcileTabs(ws, { ...snapshot, foreignAgentIds: ["archived-agent"] });
    expect(readTab()).toBeUndefined();
  });

  it("keeps the non-pinning intent for cold links while the exact host resolves the agent", () => {
    const navigateToHostAgent = vi.fn();
    const shouldNotOpenWorkspace = vi.fn();
    openInternalLink(
      { kind: "agent", serverId: "remote/2", agentId: "agent 3" },
      {
        ...createDeps(),
        openAgent: (input) => {
          resolveNavigateToAgent(input, {
            readAgentNavTarget: () => ({ agentWorkspaceId: null }),
            navigateToHostAgent,
            navigateToWorkspace: shouldNotOpenWorkspace,
          });
        },
      },
    );
    expect(navigateToHostAgent).toHaveBeenCalledWith("/h/remote%2F2/agent/agent%203?preview=1");
    expect(shouldNotOpenWorkspace).not.toHaveBeenCalled();
  });

  it("keeps the tab of an archived agent open after the layout reconciles", () => {
    const layoutStore = createWorkspaceLayoutStore(undefined, {
      getItem: async () => null,
      setItem: async () => {},
      removeItem: async () => {},
    });
    const workspaceKey = "srv-1:ws-1";
    const openAgentThroughRealNavigation: InternalLinkNavigatorDeps["openAgent"] = (input) => {
      resolveNavigateToAgent(input, {
        readAgentNavTarget: () => ({ agentWorkspaceId: "ws-1" }),
        navigateToHostAgent: () => {},
        navigateToWorkspace: (workspaceInput) =>
          navigateToWorkspace(workspaceInput, {
            getSessionWorkspaces: () => new Map([["ws-1", {} as never]]),
            isWorkspaceLayoutHydrated: () => true,
            deferOpenTab: () => null,
            openTab: (request) => layoutStore.getState().openTab(request),
            revealTab: () => {},
            revealWorkspace: () => {},
            rememberLastWorkspace: () => {},
            navigateToRoute: () => {},
          }),
      });
    };

    openInternalLink(
      { kind: "agent", serverId: "srv-1", agentId: "archived-agent" },
      { ...createDeps(), openAgent: openAgentThroughRealNavigation },
    );
    layoutStore.getState().reconcileTabs(workspaceKey, {
      agentsHydrated: true,
      terminalsHydrated: true,
      activeAgentIds: [],
      autoOpenAgentIds: [],
      standaloneTerminalIds: [],
    });

    const agentTabs = layoutStore
      .getState()
      .getWorkspaceTabs(workspaceKey)
      .filter((tab) => tab.target.kind === "agent");
    expect(agentTabs.map((tab) => tab.target)).toEqual([
      { kind: "agent", agentId: "archived-agent" },
    ]);
  });
});
