import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page, userEvent } from "@vitest/browser/context";
import { render as renderWithDefaults, cleanup, waitFor } from "@testing-library/react";
import { SidebarRoomLeads } from "./sidebar-room-leads";
import { SidebarRoomWorkProvider } from "./sidebar-room-work-context";
import { useSessionStore } from "@/stores/session-store";
import { CoreRegistriesProvider, createRegistriesRoot } from "@/core-actions/testing";
import { WorkspaceDesktopTabsRow } from "@/screens/workspace/workspace-desktop-tabs-row";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import type { WorkspaceTabPresentation } from "@/screens/workspace/workspace-tab-presentation";
import { buildDeterministicWorkspaceTabId } from "@/workspace-tabs/identity";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { agent as baseAgent, workspace as baseWorkspace } from "@/plugins/client-state/fixtures";
import type { WorkspaceTaskFinalization, AssistantConversation } from "@getpaseo/protocol/messages";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n as testI18n } from "@/i18n/i18next";
import type {
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import { SidebarSubSessionGroup } from "./sidebar-sub-session-group";
import { useAgentDescriptor } from "@/agent-presentation";
import {
  ASSISTANT_CONVERSATION_QUERY_ROOT,
  cacheAssistantConversation,
  useAssistantConversation,
  useCachedAssistantConversation,
} from "@/default-assistant/conversation";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { ParentAgentPill, useParentAgentId } from "@/subagents/parent";

function render(node: React.ReactNode, options?: Parameters<typeof renderWithDefaults>[1]) {
  return renderWithDefaults(node, { wrapper: CoreRegistriesProvider, ...options });
}

const TOP_RAIL_TEST_STYLE = { width: 900, height: 100 };
const ignoreTabAction = () => {};

const actions = vi.hoisted(() => ({
  remove: vi.fn(),
  removeLead: vi.fn(),
  pendingArchives: new Set<string>(),
  confirmArchive: vi.fn(),
  archiveLead: vi.fn(),
  archiveSubagent: vi.fn(),
  toast: { show: vi.fn(), error: vi.fn(), copied: vi.fn() },
  navigate: vi.fn(),
  scopes: vi.fn(),
  bulk: vi.fn(),
  bulkScopes: vi.fn(),
  getConversation: vi.fn(),
  prepareTimeline: vi.fn(),
  fetchTimeline: vi.fn(),
  refreshAgent: vi.fn(),
  listeners: new Set<(event: unknown) => void>(),
}));
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: actions.confirmArchive }));
const leadClient = {
  mutateAssistantConversation: actions.archiveLead,
  getDefaultAssistantConversation: actions.getConversation,
  on: (_type: string, listener: (event: unknown) => void) => {
    actions.listeners.add(listener);
    return () => actions.listeners.delete(listener);
  },
};
vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => [],
  useHostRuntimeClient: () => leadClient,
  useHostRuntimeSnapshot: () => null,
  useHostRuntimeIsConnected: () => true,
  useHostRuntimeConnectionStatus: () => "online",
  getHostRuntimeStore: () => ({
    getPendingArchiveAgentKeys: () => actions.pendingArchives,
    subscribeAgentArchive: () => () => {},
    isAgentArchiving: () => false,
    refreshDirectories: vi.fn(),
    prepareAgentTimeline: actions.prepareTimeline,
    fetchAgentTimeline: actions.fetchTimeline,
    refreshAgent: actions.refreshAgent,
  }),
}));
vi.mock("@/file-panels", () => ({
  useFilePanelOpenWithMenu: () => ({ trigger: null, pages: undefined }),
}));
vi.mock("@/screens/workspace/workspace-tab-presentation", () => ({
  WorkspaceTabIcon: () => null,
  WorkspaceTabPresentationResolver: ({
    tab,
    children,
  }: {
    tab: WorkspaceTabDescriptor;
    children: (presentation: WorkspaceTabPresentation) => React.ReactNode;
  }) => {
    const presentation = React.useMemo(
      () => ({
        key: tab.key,
        kind: tab.kind,
        label: tab.key,
        subtitle: "",
        tooltip: tab.key,
        modified: false,
        showCloseButton: true,
        titleState: "ready" as const,
        statusBucket: null,
        icon: () => null,
      }),
      [tab.key, tab.kind],
    );
    return children(presentation);
  },
}));
vi.mock("@/screens/workspace/workspace-new-tab-menu", () => ({
  WorkspaceNewTabMenuContent: () => null,
}));
vi.mock("@/contexts/toast-context", () => ({
  useToast: () => actions.toast,
}));
vi.mock("@/runtime/host-features", () => ({ useHostFeature: () => true }));
vi.mock("@/components/provider-icons", () => ({ useProviderIcon: () => () => null }));
vi.mock("@/plugins/workspace-panels/locations", () => ({
  panelTargetSupportsHostForWorkspaceKey: () => true,
}));
vi.mock("@/utils/navigate-to-agent", () => ({
  navigateToAgent: (input: { serverId: string; workspaceId: string; agentId: string }) => {
    actions.navigate(input);
    useWorkspaceLayoutStore.getState().openTab({
      workspaceKey: `${input.serverId}:${input.workspaceId}`,
      target: { kind: "agent", agentId: input.agentId },
      intent: "reveal",
    });
  },
}));
vi.mock("@/subagents", () => ({
  useArchiveSubagent: () => actions.archiveSubagent,
}));
vi.mock("@/hooks/use-delete-session-record", () => ({
  useDeleteSessionRecord: (
    serverId: string,
    id?: string,
    _done?: () => void,
    workspaceId?: string,
  ) => (id ? () => actions.removeLead(serverId, id, workspaceId) : undefined),
}));
vi.mock("@/hooks/use-delete-workspace-sessions", () => ({
  useDeleteWorkspaceSessions: (
    serverId: string,
    workspaceId: string,
    _onDeleted?: () => void,
    options?: unknown,
  ) => {
    if (options) actions.scopes(serverId, workspaceId, options);
    else actions.scopes(serverId, workspaceId);
    return { remove: () => actions.remove(serverId, workspaceId), pending: false };
  },
}));
vi.mock("@/stores/navigation-active-workspace-store", async (original) => ({
  ...(await original<typeof import("@/stores/navigation-active-workspace-store")>()),
  navigateToWorkspace: actions.navigate,
  useActiveWorkspaceSelection: () => ({ serverId: "host", workspaceId: "parent" }),
}));
vi.mock("expo-router", () => ({
  usePathname: () => "/h/host/workspace/parent",
  useRouter: () => ({ push: actions.navigate }),
}));
vi.mock("@/hooks/use-delete-completed-sub-sessions", () => ({
  useDeleteCompletedSubSessions: (serverId: string, parent: string, ids: string[]) => {
    actions.bulkScopes(serverId, parent, ids);
    return { remove: actions.bulk, pending: false };
  },
}));

vi.mock("@/components/sidebar/sidebar-workspace-row-content", () => ({
  sidebarWorkspaceRowStyles: { rowIndented: {} },
}));

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  actions.archiveSubagent.mockClear();
  actions.remove.mockClear();
  actions.removeLead.mockClear();
  actions.navigate.mockClear();
  actions.scopes.mockClear();
  actions.bulk.mockClear();
  actions.bulkScopes.mockClear();
});

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(async () => {
  cleanup();
  for (const mount of mounted.splice(0)) {
    act(() => mount.root.unmount());
    mount.container.remove();
  }
  await testI18n.changeLanguage("en");
});

function entry(
  workspaceId: string,
  statusBucket: SidebarWorkspaceEntry["statusBucket"],
): SidebarWorkspaceEntry {
  return {
    workspaceKey: `host:${workspaceId}`,
    serverId: "host",
    workspaceId,
    projectViewKey: "paseo",
    projectName: "paseo",
    workspaceDirectory: `/repo/${workspaceId}`,
    workspaceDirectoryLabel: workspaceId,
    projectKind: "git",
    workspaceKind: "worktree",
    name: workspaceId,
    title: null,
    parentWorkspaceId: "parent",
    currentBranch: workspaceId,
    statusBucket,
    waitingOn: 0,
    heartbeatCount: 0,
    createdAt: null,
    lastUserMessageAt: null,
    sessionCount: 1,
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
  };
}

function placement(source: SidebarWorkspaceEntry): SidebarWorkspacePlacement {
  return {
    workspaceKey: source.workspaceKey,
    serverId: source.serverId,
    workspaceId: source.workspaceId,
    projectViewKey: source.projectViewKey,
    projectName: source.projectName,
    projectKind: source.projectKind,
    workspaceKind: source.workspaceKind,
    name: source.name,
  };
}

type ArchivedSubSessions = NonNullable<SidebarWorkspaceEntry["archivedSubSessions"]>;

function renderTestRow(row: SidebarWorkspacePlacement) {
  return (
    <div key={row.workspaceKey} data-testid={`row-${row.workspaceId}`}>
      {row.name}
    </div>
  );
}

async function mountGroup(
  language: string,
  entries: SidebarWorkspaceEntry[],
  archivedSubSessions?: ArchivedSubSessions,
) {
  await testI18n.changeLanguage(language);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRegistriesRoot(container);
  mounted.push({ root, container });
  act(() =>
    root.render(
      <SidebarSubSessionGroup
        serverId="host"
        parentKey="host:parent"
        parentName="Assistant"
        subSessions={entries.map(placement)}
        archivedSubSessions={archivedSubSessions}
        workspaceEntriesByKey={new Map(entries.map((item) => [item.workspaceKey, item]))}
        renderRow={renderTestRow}
      />,
    ),
  );
  return container;
}

describe("SidebarSubSessionGroup", () => {
  it("shows live sub-sessions and folds finished ones into a collapsed Done toggle", async () => {
    const container = await mountGroup(
      "ko",
      [
        entry("running-worker", "running"),
        entry("finished-worker", "done"),
        entry("second-finished", "done"),
      ],
      [
        {
          workspaceId: "cleaned-up",
          name: "Cleaned-up review",
          archivedAt: "2026-11-11T00:00:00.000Z",
          agentId: "worker-agent",
        },
      ],
    );

    expect(container.querySelector('[data-testid="row-running-worker"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="row-finished-worker"]')).toBeNull();
    const toggle = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-sub-sessions-done-toggle-host:parent"]',
    );
    expect(toggle?.textContent).toBe("완료 (3)");
    expect(
      container
        .querySelector('[data-testid="sidebar-sub-sessions-host:parent"]')
        ?.getAttribute("aria-label"),
    ).toBe("Assistant의 하위 세션");

    act(() => toggle?.click());

    expect(container.querySelector('[data-testid="row-finished-worker"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="row-second-finished"]')).not.toBeNull();
    const archivedRow = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-archived-sub-session-host:cleaned-up"]',
    );
    expect(archivedRow?.textContent).toBe("Cleaned-up review");
    act(() => toggle?.click());

    expect(container.querySelector('[data-testid="row-finished-worker"]')).toBeNull();
  });

  it("shows the config blocker without opening a tooltip", async () => {
    const container = await mountGroup(
      "ko",
      [entry("worker", "done")],
      [
        {
          workspaceId: "config-copy",
          name: "Config",
          archivedAt: "2026-11-11T00:00:00.000Z",
          workspacePurpose: "task",
          agentId: "config-worker",
          taskFinalization: {
            ...retiredJournal,
            workspaceId: "config-copy",
            phase: "blocked",
            reason: "Unpublished paseo.json differs from verified local main history",
          },
        },
      ],
    );
    expect(testElement(container, "task-finalization-config-copy").textContent).toContain(
      "paseo.json",
    );
  });

  it("collapses archived tasks without completion evidence outside active work and Done deletion", async () => {
    const container = await mountGroup(
      "en",
      [entry("finished-worker", "done")],
      [
        {
          workspaceId: "archived-pm",
          name: "Archived PM task",
          archivedAt: "2026-11-11T00:00:00.000Z",
          workspacePurpose: "task",
          agentId: "old-pm",
        },
        {
          workspaceId: "blocked-archive",
          name: "Blocked archived task",
          archivedAt: "2026-11-11T00:00:00.000Z",
          workspacePurpose: "task",
          agentId: "blocked-agent",
          taskFinalization: { ...retiredJournal, phase: "blocked", workspaceId: "blocked-archive" },
        },
      ],
    );
    const archiveRow = '[data-testid="sidebar-archived-sub-session-host:archived-pm"]';
    const history = testElement(container, "sidebar-archived-task-history-toggle-host:parent");
    expect(history.textContent).toBe("Archived task history (1)");
    expect(container.querySelector(archiveRow)).toBeNull();
    expect(container.textContent).not.toContain("Task in progress");
    expect(testElement(container, "task-finalization-blocked-archive").textContent).toContain(
      "Cleanup blocked",
    );
    expect(testElement(container, "sidebar-sub-sessions-done-toggle-host:parent").textContent).toBe(
      "Done (1)",
    );
    expect(actions.bulkScopes).toHaveBeenLastCalledWith("host", "parent", ["finished-worker"]);
    act(() => history.click());
    expect(container.querySelector(archiveRow)).not.toBeNull();
    expect(testElement(container, "task-finalization-archived-pm").textContent).toBe(
      "Archived · completion not verified",
    );
    expect(
      testElement(container, "sidebar-archived-sub-session-delete-host:archived-pm"),
    ).toBeTruthy();
    expect(actions.remove).not.toHaveBeenCalled();
    act(() => history.click());
    expect(container.querySelector(archiveRow)).toBeNull();
  });

  it("keeps empty preparation history separate from completed sessions", async () => {
    const container = await mountGroup(
      "en",
      [],
      [
        {
          workspaceId: "agentless",
          name: "Agentless",
          archivedAt: "2026-11-11T00:00:00.000Z",
          agentId: null,
        },
      ],
    );
    const toggle = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-workspace-history-toggle-host:parent"]',
    );
    expect(toggle?.textContent).toBe("Workspace history (1)");
    expect(
      container.querySelector('[data-testid="sidebar-sub-sessions-done-toggle-host:parent"]'),
    ).toBeNull();

    act(() => toggle?.click());
    expect(
      container.querySelector('[data-testid="sidebar-archived-sub-session-host:agentless"]'),
    ).not.toBeNull();
    const remove = testElement(container, "sidebar-archived-sub-session-delete-host:agentless");
    expect(remove.getAttribute("aria-label")).toBe("Remove record");
    act(() => remove.click());
    expect(actions.remove).toHaveBeenCalledWith("host", "agentless");
    expect(actions.scopes).toHaveBeenCalledWith("host", "agentless", {
      historyScope: { roomWorkspaceId: "parent", leadAssociation: undefined },
    });
    expect(actions.navigate).not.toHaveBeenCalled();
  });

  it("opens a cleaned-up childs history without navigating to its missing workspace", async () => {
    actions.navigate.mockClear();
    const container = await mountGroup(
      "en",
      [],
      [
        {
          workspaceId: "cleaned",
          name: "Completed child",
          archivedAt: "2026-11-11T00:00:00.000Z",
          agentId: "worker",
        },
      ],
    );
    act(() =>
      container
        .querySelector<HTMLElement>("[data-testid=sidebar-sub-sessions-done-toggle-host\\:parent]")
        ?.click(),
    );
    const row = container.querySelector<HTMLElement>(
      "[data-testid=sidebar-archived-sub-session-host\\:cleaned]",
    );
    await userEvent.keyboard("{Tab}");
    act(() => row?.focus());
    expect(document.activeElement).toBe(row);
    expect(row?.matches(":focus-visible")).toBe(true);
    expect(getComputedStyle(row!).outlineStyle).toBe("solid");
    expect(Number.parseFloat(getComputedStyle(row!).outlineWidth)).toBeGreaterThan(0);
    act(() => row?.click());
    expect(actions.navigate).toHaveBeenCalledWith({
      pathname: "/h/[serverId]/history/[agentId]",
      params: {
        serverId: "host",
        agentId: "worker",
        workspaceId: "cleaned",
        parentWorkspaceId: "parent",
        name: "Completed child",
      },
    });
    expect(container.querySelector("[data-testid=history-dialog]")).toBeNull();
    // Normal host routing keeps the global sidebar instead of mounting an overlay.
    act(() => row?.click());
    expect(actions.navigate).toHaveBeenCalledTimes(2);
    // Deletion is a separate sibling button, never nested inside the open-history button.
    expect(container.querySelector("button button")).toBeNull();
    expect(actions.remove).not.toHaveBeenCalled();
  });

  it("removes only the selected completed child without opening its history", async () => {
    const container = await mountGroup(
      "en",
      [],
      [
        {
          workspaceId: "child",
          name: "Child",
          archivedAt: "2026-11-11T00:00:00.000Z",
          agentId: "agent",
        },
      ],
    );
    act(() =>
      container
        .querySelector<HTMLElement>('[data-testid="sidebar-sub-sessions-done-toggle-host:parent"]')
        ?.click(),
    );
    act(() =>
      container
        .querySelector<HTMLElement>(
          '[data-testid="sidebar-archived-sub-session-delete-host:child"]',
        )
        ?.click(),
    );
    expect(actions.scopes).toHaveBeenCalledWith("host", "child");
    expect(actions.remove).toHaveBeenCalledTimes(1);
    expect(actions.remove).toHaveBeenCalledWith("host", "child");
    expect(actions.navigate).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="history-dialog"]')).toBeNull();
    expect(container.querySelector("button button")).toBeNull();
  });

  it("offers one icon action for completed children only, without expanding or opening a child", async () => {
    const container = await mountGroup(
      "en",
      [entry("running", "needs_input"), entry("finished", "done")],
      [
        {
          workspaceId: "archived",
          name: "Archived",
          archivedAt: "2026-11-11T00:00:00Z",
          agentId: "child",
        },
      ],
    );
    const remove = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-sub-sessions-delete-done-host:parent"]',
    );
    expect(remove?.textContent).toBe("");
    expect(actions.bulkScopes).toHaveBeenCalledWith("host", "parent", ["finished", "archived"]);
    act(() => remove?.click());
    expect(actions.bulk).toHaveBeenCalledTimes(1);
    expect(actions.navigate).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="sidebar-sub-sessions-done-host:parent"]'),
    ).toBeNull();
    expect(container.querySelector("button button")).toBeNull();
  });

  it("omits the Done toggle while every sub-session is still working", async () => {
    const container = await mountGroup("en", [entry("running-worker", "needs_input")]);

    expect(container.querySelector('[data-testid="row-running-worker"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="sidebar-sub-sessions-done-toggle-host:parent"]'),
    ).toBeNull();
  });
});

function conversation(logicalId: string, ids: string[]): AssistantConversation {
  return {
    logicalId,
    activeAgentId: ids.at(-1)!,
    activeWorkspaceId: "parent",
    segments: ids.map((agentId) => ({
      agentId,
      workspaceId: "parent",
      provider: "codex",
      model: null,
      createdAt: "2026-11-14T00:00:00Z",
    })),
  };
}
const leadA = conversation("logical-a", ["lead-a", "a-continuation"]);
const leadB = conversation("logical-b", ["lead-b"]);
async function mountLeads(
  width = 320,
  runningChild = false,
  secondWork = false,
  assistantRoom = true,
  conversations = [leadA, leadB],
) {
  await testI18n.changeLanguage("en");
  useSessionStore.setState({ sessions: {}, agentLastActivity: new Map() });
  const store = useSessionStore.getState();
  store.initializeSession("host", null);
  const agents = conversations
    .flatMap((item) => item.segments.map((segment) => segment.agentId))
    .map((id) =>
      Object.assign({}, baseAgent, {
        id,
        serverId: "host",
        workspaceId: "parent",
        title: id === "lead-b" ? "Second lead" : "First lead",
        labels: { "paseo.role": "assistant" },
        status: "idle" as const,
        requiresAttention: false,
        attentionReason: null,
        pendingPermissions: [],
        turn: { phase: "idle" as const, cancellationRequestId: null },
      }),
    );
  store.setAgents("host", new Map((assistantRoom ? agents : []).map((agent) => [agent.id, agent])));
  if (runningChild)
    store.setAgents(
      "host",
      (previous) =>
        new Map([
          ...previous,
          [
            "shared-child",
            {
              ...baseAgent,
              id: "shared-child",
              serverId: "host",
              workspaceId: "room-source",
              status: "running",
              requiresAttention: false,
              attentionReason: null,
              pendingPermissions: [],
              labels: { "paseo.parent-agent-id": "lead-a", "paseo.parent-server-id": "host" },
            },
          ],
        ]),
    );
  useWorkspaceLayoutStore.setState(useWorkspaceLayoutStore.getInitialState(), true);
  useSidebarCollapsedSectionsStore.setState({ collapsedWorkspaceGroupKeys: new Set() });
  actions.getConversation.mockClear();
  actions.getConversation.mockImplementation(async ({ agentId }: { agentId: string }) => ({
    conversation: conversations.find((item) =>
      item.segments.some((segment) => segment.agentId === agentId),
    )!,
    error: null,
  }));
  const records: SidebarWorkspaceEntry[] = [
    entry("owned-1", runningChild ? "running" : "done"),
    entry("owned-2", "done"),
    {
      ...entry("room-source", "done"),
      sessionCount: 0,
      workspacePurpose: "source" as const,
      leadAssociation: {
        serverId: "host",
        roomWorkspaceId: "parent",
        logicalId: "logical-a",
        anchorAgentId: "lead-a",
      },
    },
    {
      ...entry("lab-source", "done"),
      sessionCount: 0,
      workspacePurpose: "source" as const,
      leadAssociation: {
        serverId: "host",
        roomWorkspaceId: "parent",
        logicalId: "logical-a",
        anchorAgentId: "lead-a",
      },
    },
    {
      ...entry("avatar-source", "done"),
      sessionCount: 0,
      workspacePurpose: "planned" as const,
      leadAssociation: {
        serverId: "host",
        roomWorkspaceId: "parent",
        logicalId: "logical-b",
        anchorAgentId: "lead-b",
      },
    },
  ].map((record, index) =>
    index < 2
      ? Object.assign(record, { creatorAgent: { serverId: "host", agentId: "a-continuation" } })
      : record,
  );
  if (secondWork) {
    records.push({ ...entry("unknown-workspace", "done"), sessionCount: undefined });
    records.push({ ...entry("unknown-zero", "done"), sessionCount: 0 });
    records.push({
      ...entry("owned-b", "done"),
      creatorAgent: { serverId: "host", agentId: "lead-b" },
    });
  }
  const container = document.createElement("div");
  container.style.width = `${width}px`;
  document.body.appendChild(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const archive: NonNullable<SidebarWorkspaceEntry["archivedSubSessions"]> = [
    {
      workspaceId: "empty-preparation",
      name: "Empty preparation",
      archivedAt: "2026-11-14T00:00:00Z",
      agentId: null,
      sessionCount: 0,
      workspacePurpose: "preparation",
      leadAssociation: {
        serverId: "host",
        roomWorkspaceId: "parent",
        logicalId: "logical-a",
        anchorAgentId: "lead-a",
      },
    },
  ];
  archive.push({
    workspaceId: "second-empty-preparation",
    name: "Second empty preparation",
    archivedAt: "2026-11-14T00:00:00Z",
    agentId: null,
    sessionCount: 0,
    workspacePurpose: "preparation",
    leadAssociation: {
      serverId: "host",
      roomWorkspaceId: "parent",
      logicalId: "logical-a",
      anchorAgentId: "lead-a",
    },
  });
  if (secondWork)
    archive.push({
      workspaceId: "unknown-history",
      name: "Unassigned task",
      archivedAt: "2026-11-14T00:00:00Z",
      agentId: "unknown-agent",
      sessionCount: 1,
    });
  if (secondWork)
    archive.push(
      {
        workspaceId: "known-agent-zero",
        name: "Known conversation",
        archivedAt: "2026-11-14T00:00:00Z",
        agentId: "stored-agent",
        sessionCount: 0,
      },
      {
        workspaceId: "unknown-count",
        name: "Unknown inventory",
        archivedAt: "2026-11-14T00:00:00Z",
        agentId: null,
      },
    );
  if (!assistantRoom) {
    for (const record of records) record.leadAssociation = undefined;
    for (const record of archive) record.leadAssociation = undefined;
  }
  const missingEntries = new Set<string>();
  const emptyRows = new Set<string>();
  const renderRoomRow = makeTestRoomRenderer(emptyRows);
  const draw = (leadsOnly = false) => (
    <QueryClientProvider client={queryClient}>
      <SidebarRoomWorkProvider
        parentKey="host:parent"
        subSessions={records.map(placement)}
        workspaceEntriesByKey={
          new Map(
            records
              .filter((item) => !missingEntries.has(item.workspaceId))
              .map((item) => [item.workspaceKey, item]),
          )
        }
        renderRow={renderRoomRow}
      >
        <SidebarRoomLeads
          leadsOnly={leadsOnly}
          serverId="host"
          workspaceId="parent"
          parentName="Room"
          archivedSubSessions={archive}
        />
      </SidebarRoomWorkProvider>
    </QueryClientProvider>
  );
  render(draw(), { container });
  await waitFor(() =>
    expect(
      container.querySelector(
        assistantRoom
          ? '[data-testid="sidebar-lead-host:lead-a"]'
          : '[data-testid="row-room-source"]',
      ),
    ).not.toBeNull(),
  );
  return {
    container,
    queryClient,
    records,
    archive,
    missingEntries,
    emptyRows,
    redraw: (leadsOnly = false) => render(draw(leadsOnly), { container }),
  };
}
async function readContextMenuRows(menu: string) {
  await expect.element(page.getByTestId(menu)).toBeVisible();
  return Array.from(testElement(document.body, menu).querySelectorAll("[role=menuitem]")).map(
    (item) => ({
      label: item.textContent?.trim() ?? "",
      disabled: item.getAttribute("aria-disabled") === "true",
      icon: item.querySelector("[data-icon]")?.getAttribute("data-icon") ?? null,
      iconColor: item.querySelector("[data-icon]")?.getAttribute("color") ?? null,
    }),
  );
}
function makeTestRoomRenderer(emptyRows: ReadonlySet<string>) {
  return (item: SidebarWorkspacePlacement) =>
    emptyRows.has(item.workspaceId) ? null : renderTestRow(item);
}

function testElement(container: HTMLElement, id: string) {
  const element = container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!element) throw new Error(`Missing ${id}`);
  return element;
}
function patchLead(id: string, fields: Partial<typeof baseAgent>) {
  const next = new Map(useSessionStore.getState().sessions.host!.agents);
  next.set(id, { ...next.get(id)!, ...fields });
  act(() => useSessionStore.getState().setAgents("host", next));
}
function removeActiveSegment() {
  const next = new Map(useSessionStore.getState().sessions.host!.agents);
  next.delete("a-continuation");
  act(() => useSessionStore.getState().setAgents("host", next));
}
function TestChildParentLink({ agentId }: { agentId: string }) {
  const parentAgentId = useParentAgentId("host", agentId);
  return parentAgentId ? <ParentAgentPill serverId="host" parentAgentId={parentAgentId} /> : null;
}

describe("logical lead task hierarchy", () => {
  it("keeps both leads in the lead summary without showing children or changing the full tree", async () => {
    const { container, redraw } = await mountLeads(320, true);
    const toggle = "sidebar-lead-toggle-host:lead-a";
    expect(testElement(container, toggle).getAttribute("aria-expanded")).toBe("true");
    redraw(true);
    expect(testElement(container, "sidebar-lead-host:lead-a").textContent).toContain("First lead");
    expect(testElement(container, "sidebar-lead-host:lead-b").textContent).toContain("Second lead");
    expect(
      container.querySelector(
        '[data-testid^="sidebar-lead-toggle-"],[data-testid^="sidebar-sub-sessions-"],[data-testid^="sidebar-room-recovery-"],[data-testid^="row-"]',
      ),
    ).toBeNull();
    redraw();
    expect(testElement(container, toggle).getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[data-testid^="sidebar-sub-sessions-"]')).not.toBeNull();
  });

  it("uses the same disclosure and keeps newly created children linked to the promoted lead", async () => {
    const { container } = await mountLeads(320, true);
    patchLead("shared-child", {
      title: "Promoted lead",
      metadata: { "paseo.coordination-role": "lead" },
    });
    const toggle = await page.getByTestId("sidebar-lead-toggle-host:shared-child").element();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const promotedGroup = "sidebar-sub-sessions-host:parent:lead:promoted:shared-child";
    expect(testElement(container, promotedGroup)).toBeTruthy();

    const id = "new-child-of-promoted";
    const updated = new Map(useSessionStore.getState().sessions.host!.agents);
    updated.set(id, {
      ...baseAgent,
      id,
      title: "Newly delegated child",
      serverId: "host",
      workspaceId: "room-source",
      parentAgentId: "shared-child",
      labels: { "paseo.parent-agent-id": "shared-child", "paseo.parent-server-id": "host" },
      status: "running",
    });
    act(() => useSessionStore.getState().setAgents("host", updated));
    const row = `[data-testid="sidebar-lead-work-host:${id}"]`;
    await waitFor(() =>
      expect(testElement(container, promotedGroup).querySelector(row)).toBeTruthy(),
    );
    expect(container.querySelectorAll(row)).toHaveLength(1);
    expect(
      container.querySelector(
        `[data-testid="sidebar-sub-sessions-host:parent:lead:logical-a"] ${row}`,
      ),
    ).toBeNull();
    await page.getByTestId("sidebar-lead-toggle-host:shared-child").click();
    expect(container.querySelector(row)).toBeNull();
    await page.getByTestId("sidebar-lead-toggle-host:shared-child").click();
    expect(testElement(container, promotedGroup).querySelector(row)).toBeTruthy();

    const header = render(<TestChildParentLink agentId={id} />);
    const parentLink = header.getByTestId("composer-parent-agent-pill");
    expect(parentLink.textContent).toContain("Promoted lead");
    await userEvent.click(parentLink);
    expect(actions.navigate).toHaveBeenLastCalledWith({
      serverId: "host",
      agentId: "shared-child",
    });
    expect(useSessionStore.getState().sessions.host!.agents.get(id)?.parentAgentId).toBe(
      "shared-child",
    );
  });

  it("puts the same promoted child in the lead list and removes that projection on demotion", async () => {
    const { container } = await mountLeads(320, true);
    const promoted = '[data-testid="sidebar-lead-host:shared-child"]';
    const child = '[data-testid="sidebar-lead-work-host:shared-child"]';
    expect(container.querySelector(promoted)).toBeNull();
    patchLead("shared-child", {
      title: "Shared child",
      metadata: { "paseo.coordination-role": "lead" },
    });
    await waitFor(() =>
      expect(container.querySelector(promoted)?.textContent).toContain("Shared child"),
    );
    expect(container.querySelector(child)).toBeNull();
    const current = useSessionStore.getState().sessions.host!.agents.get("shared-child");
    expect(current?.workspaceId).toBe("room-source");
    expect(current?.labels?.["paseo.parent-agent-id"]).toBe("lead-a");
    patchLead("shared-child", { metadata: { "paseo.coordination-role": "worker" } });
    await waitFor(() => expect(container.querySelector(promoted)).toBeNull());
  });

  it("shows named active and idle staff directly beneath their lead, not just the four shared or solo task folders", async () => {
    const { container, records, redraw } = await mountLeads(320);
    const staff = [
      ["daon", "Trader · 다온 (PM)", "staff"],
      ["seojin", "Trader · 서진 (CIO)", "staff"],
      ["jihu", "Trader · 지후 (리스크)", "staff"],
      ["ian", "Trader · 이안 (퀀트 A)", "staff"],
      ["doyun", "Trader · 도윤 (퀀트 B)", "staff"],
      ["sea", "Trader · 세아 (검증)", "staff"],
      ["haram", "Trader · 하람 (반대검토)", "staff"],
      ["yuna", "Trader · 유나 (디자이너)", "step5"],
      ["roa", "Trader · 로아 (개발 2)", "env"],
      ["jun", "Trader · 준 (개발 1)", "step3"],
    ] as const;
    records.splice(0, records.length);
    for (const id of ["staff", "step5", "env", "step3"] as const) {
      let sessionCount = 0;
      for (const [, , workspaceId] of staff) if (workspaceId === id) sessionCount++;
      records.push({
        ...entry(id, id === "env" ? "running" : "done"),
        workspaceKind: id === "staff" ? "directory" : "worktree",
        sessionCount,
        leadAssociation: {
          serverId: "host",
          roomWorkspaceId: "parent",
          logicalId: "logical-a",
          anchorAgentId: "lead-a",
        },
      });
    }
    records.push({ ...entry("recovery-unassigned", "done"), sessionCount: 0 });
    const agents = new Map(useSessionStore.getState().sessions.host!.agents);
    for (const [id, title, workspaceId] of staff) {
      agents.set(id, {
        ...baseAgent,
        id,
        title,
        serverId: "host",
        workspaceId,
        background: false,
        archivedAt: null,
        status: id === "roa" ? "running" : "idle",
        turn: { phase: "idle", cancellationRequestId: null },
        requiresAttention: false,
        attentionReason: null,
        pendingPermissions: [],
        labels: { "paseo.parent-agent-id": "lead-a", "paseo.parent-server-id": "host" },
      });
    }
    for (const id of ["background-staff", "archived-staff", "inferred-other-host"]) {
      agents.set(id, {
        ...agents.get("daon")!,
        id,
        background: id === "background-staff",
        archivedAt: id === "archived-staff" ? new Date() : null,
        labels:
          id === "inferred-other-host"
            ? { "paseo.parent-agent-id": "lead-a", "paseo.parent-server-id": "other-host" }
            : { "paseo.parent-agent-id": "lead-a", "paseo.parent-server-id": "host" },
      });
    }
    act(() => {
      useSessionStore.getState().setAgents("host", agents);
      redraw();
    });
    const lead = testElement(container, "sidebar-sub-sessions-host:parent:lead:logical-a");
    const sibling = testElement(container, "sidebar-sub-sessions-host:parent:lead:logical-b");
    for (const [id, title] of staff) {
      const row = testElement(lead, `sidebar-lead-work-host:${id}`);
      expect(row.textContent).toBe(title);
      expect(sibling.querySelector(`[data-testid="sidebar-lead-work-host:${id}"]`)).toBeNull();
    }
    for (const id of ["background-staff", "archived-staff", "inferred-other-host"])
      expect(container.querySelector(`[data-testid="sidebar-lead-work-host:${id}"]`)).toBeNull();
    expect(testElement(container, "sidebar-lead-work-status-lead-a:running").textContent).toBe(
      "10",
    );

    // Clicking an employee opens their actual existing session in its own workspace.
    act(() => testElement(lead, "sidebar-lead-work-host:daon").click());
    expect(actions.navigate).toHaveBeenLastCalledWith({
      serverId: "host",
      workspaceId: "staff",
      agentId: "daon",
      pin: true,
    });
    expect(testElement(lead, "row-env")).toBeTruthy();
    const recovery = testElement(container, "sidebar-room-recovery-host:parent");
    expect(recovery.textContent).not.toContain("need their lead or workspace purpose");
    expect(testElement(recovery, "sidebar-ownership-review-host:recovery-unassigned")).toBeTruthy();
    expect(lead.querySelector('[data-testid^="sidebar-ownership-review-"]')).toBeNull();
  });

  it("omits archived rows and counts but preserves active blocked work", async () => {
    const { container, records, archive, redraw } = await mountLeads();
    const journal: WorkspaceTaskFinalization = {
      id: "review",
      phase: "retired",
      workspaceId: "owned-1",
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
    records[0]!.taskFinalization = journal;
    archive.push({
      workspaceId: "retired-history",
      name: "Retired history",
      archivedAt: "now",
      agentId: "old-worker",
      sessionCount: 1,
      leadAssociation: journal.lead,
      taskFinalization: { ...journal, workspaceId: "retired-history" },
      taskCleanupAccounting: { state: "purged", logicalBytes: 10, reclaimedRoots: 1 },
    });
    archive.push({
      workspaceId: "blocked-history",
      name: "Blocked history",
      archivedAt: "now",
      agentId: "blocked-worker",
      sessionCount: 1,
      leadAssociation: journal.lead,
      taskFinalization: {
        ...journal,
        workspaceId: "blocked-history",
        phase: "blocked",
        reason: "Task branch advanced; branch was preserved",
      },
    });
    archive.push({
      workspaceId: "user-history",
      name: "User archive",
      archivedAt: "now",
      agentId: "user-agent",
      sessionCount: 1,
      workspacePurpose: "preparation",
      leadAssociation: journal.lead,
      taskFinalization: { ...journal, workspaceId: "user-history" },
    });
    const staleWorker = {
      ...baseAgent,
      id: "old-worker",
      serverId: "host",
      workspaceId: "retired-history",
      archivedAt: null,
      status: "running" as const,
      requiresAttention: true,
      attentionReason: "finished" as const,
      labels: { "paseo.parent-agent-id": "lead-a", "paseo.parent-server-id": "host" },
    };
    const agentsWithRetiredWorker = new Map(useSessionStore.getState().sessions.host!.agents);
    agentsWithRetiredWorker.set(staleWorker.id, staleWorker);
    act(() => useSessionStore.getState().setAgents("host", agentsWithRetiredWorker));
    redraw();
    expect(
      container.querySelector('[data-testid="sidebar-lead-work-status-lead-a:attention"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="sidebar-lead-work-status-lead-a:running"]'),
    ).toBeNull();
    const done = testElement(
      container,
      "sidebar-sub-sessions-done-toggle-host:parent:lead:logical-a",
    );
    expect(done.textContent).toBe("Done (1)");
    act(() => done.click());
    expect(container.querySelector('[data-testid="row-owned-1"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="sidebar-archived-sub-session-host:retired-history"]'),
    ).toBeNull();
    expect(testElement(container, "row-owned-2")).toBeTruthy();
    for (const id of ["user-history", "blocked-history"]) {
      expect(
        container.querySelector(`[data-testid="sidebar-archived-sub-session-host:${id}"]`),
      ).toBeNull();
    }
    expect(container.querySelector('[data-testid="task-finalization-retired-history"]')).toBeNull();
    expect(actions.bulkScopes).toHaveBeenLastCalledWith("host", "parent", ["owned-2"]);
    expect(testElement(container, "sidebar-room-workspace-avatar-source")).toBeTruthy();
    records[0]!.taskFinalization = { ...journal, phase: "blocked" };
    archive.push({
      workspaceId: "owned-1",
      name: "Stale archive",
      archivedAt: "before",
      agentId: "stale-owned",
      leadAssociation: journal.lead,
      taskFinalization: journal,
    });
    redraw();
    expect(testElement(container, "row-owned-1")).toBeTruthy();
  });

  it.each([220, 300, 320])(
    "shows actual Done2 under A and planned B without internal source/history rows at %ipx",
    async (width) => {
      const { container } = await mountLeads(width);
      expect(actions.getConversation).toHaveBeenCalledTimes(2);
      const doneId = "sidebar-sub-sessions-done-toggle-host:parent:lead:logical-a";
      expect(testElement(container, doneId).textContent).toBe("Done (2)");
      expect(
        container.querySelector(
          '[data-testid="sidebar-sub-sessions-done-toggle-host:parent:lead:logical-b"]',
        ),
      ).toBeNull();
      const aGroup = testElement(container, "sidebar-sub-sessions-host:parent:lead:logical-a");
      const bGroup = testElement(container, "sidebar-sub-sessions-host:parent:lead:logical-b");
      expect(testElement(bGroup, "sidebar-room-workspace-avatar-source").textContent).toContain(
        "Not started",
      );
      for (const id of ["room-source", "lab-source"])
        expect(container.querySelector(`[data-testid="sidebar-room-workspace-${id}"]`)).toBeNull();
      expect(
        container.querySelector('[data-testid^="sidebar-workspace-history-toggle-"]'),
      ).toBeNull();
      expect(container.textContent).not.toContain("Room workspaces");
      expect(container.textContent).not.toContain("Workspace history");
      expect(
        aGroup.querySelector('[data-testid="sidebar-room-workspace-avatar-source"]'),
      ).toBeNull();
      expect(container.querySelector('[data-testid^="sidebar-lead-status-"]')).toBeNull();
      expect(actions.scopes).toHaveBeenCalledWith("host", "avatar-source", {
        historyScope: {
          roomWorkspaceId: "parent",
          leadAssociation: {
            serverId: "host",
            roomWorkspaceId: "parent",
            logicalId: "logical-b",
            anchorAgentId: "lead-b",
          },
          itemKind: "planned",
        },
      });
      expect(
        testElement(container, "sidebar-planned-remove-avatar-source").getAttribute("aria-label"),
      ).toBe("Remove record");
      expect(container.querySelector("button button")).toBeNull();
      const before = actions.navigate.mock.calls.length;
      act(() => testElement(bGroup, "sidebar-room-workspace-avatar-source").click());
      expect(actions.navigate.mock.calls.length).toBe(before + 1);
      expect(actions.navigate).toHaveBeenLastCalledWith({
        serverId: "host",
        workspaceId: "avatar-source",
      });
      const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace["host:avatar-source"]!;
      expect(JSON.stringify(layout.root)).toContain('"kind":"files"');
      expect(JSON.stringify(layout.root)).not.toContain('"kind":"agent"');
      if (width === 320) await page.screenshot({ element: container });
      act(() => testElement(container, doneId).click());
      expect(testElement(container, "row-owned-1")).toBeTruthy();
      expect(testElement(container, "row-owned-2")).toBeTruthy();
      expect(actions.bulkScopes).toHaveBeenCalledWith("host", "parent", ["owned-1", "owned-2"]);
      if (width === 320) await page.screenshot({ element: container });
      const beforeNav = actions.navigate.mock.calls.length;
      act(() => testElement(container, "sidebar-lead-toggle-host:lead-a").click());
      expect(actions.navigate.mock.calls.length).toBe(beforeNav);
      expect(container.querySelector('[data-testid="row-owned-1"]')).toBeNull();
      expect(
        testElement(container, "sidebar-lead-toggle-host:lead-a").getAttribute("aria-expanded"),
      ).toBe("false");
      act(() => testElement(container, "sidebar-lead-host:lead-a").click());
      expect(actions.navigate).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "lead-a", workspaceId: "parent" }),
      );
      expect(testElement(container, "sidebar-lead-host:lead-a").getAttribute("aria-selected")).toBe(
        "true",
      );
      const persisted = await AsyncStorage.getItem("sidebar-collapsed-sections");
      expect(persisted).not.toBeNull();
      await act(async () => {
        await useSidebarCollapsedSectionsStore.setState({ collapsedWorkspaceGroupKeys: new Set() });
      });
      await AsyncStorage.setItem("sidebar-collapsed-sections", persisted!);
      await act(async () => {
        await useSidebarCollapsedSectionsStore.persist.rehydrate();
      });
      expect(
        testElement(container, "sidebar-lead-toggle-host:lead-a").getAttribute("aria-expanded"),
      ).toBe("false");
      expect(
        testElement(container, "sidebar-lead-toggle-host:lead-b").getAttribute("aria-expanded"),
      ).toBe("true");
      for (const id of ["sidebar-lead-host:lead-a", "sidebar-lead-host:lead-b"]) {
        const bounds = testElement(container, id).getBoundingClientRect();
        expect(bounds.right).toBeLessThanOrEqual(container.getBoundingClientRect().right + 1);
      }
      await page.screenshot({ element: container });
    },
  );
  it("opens Delete Session on a real right-click and targets the lead anchor, not the group", async () => {
    await mountLeads(420);
    await page.getByTestId("sidebar-lead-host:lead-a").click({ button: "right" });
    const action = page.getByTestId("sidebar-lead-delete-session-host:lead-a");
    await expect.element(action).toBeVisible();
    expect(actions.navigate).not.toHaveBeenCalled();
    expect(actions.removeLead).not.toHaveBeenCalled();
    await action.click();
    expect(actions.removeLead).toHaveBeenCalledExactlyOnceWith("host", "lead-a", "parent");
    expect(actions.remove).not.toHaveBeenCalled();
    await expect
      .element(page.getByTestId("sidebar-lead-delete-session-host:lead-b"))
      .not.toBeInTheDocument();
  });
  it("matches the actual top tab menu and runs the same callbacks on trusted right-click", async () => {
    const { queryClient } = await mountLeads(420);
    await act(() => testI18n.changeLanguage("ko"));
    const layoutStore = useWorkspaceLayoutStore.getState();
    const workspaceKey = "host:parent";
    const tabA = { kind: "agent", agentId: "lead-a" } as const;
    const tabB = { kind: "agent", agentId: "lead-b" } as const;
    act(() => {
      layoutStore.openTab({ workspaceKey, target: tabA, intent: "reveal" });
      layoutStore.openTab({ workspaceKey, target: tabB, intent: "reveal" });
    });
    const paneId =
      useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey]!.focusedPaneId!;
    const openTabs = layoutStore.getWorkspaceTabs(workspaceKey);
    const items = [];
    for (const target of [tabA, tabB]) {
      const tab = openTabs.find(
        (openTab) => openTab.target.kind === "agent" && openTab.target.agentId === target.agentId,
      )!;
      items.push({
        tab: { ...tab, kind: target.kind, key: buildDeterministicWorkspaceTabId(target) },
        isActive: target.agentId === "lead-b",
        isCloseHovered: false,
        isClosingTab: false,
      });
    }
    const exactTab = items.find(
      (item) => item.tab.target.kind === "agent" && item.tab.target.agentId === "lead-a",
    )!.tab;
    const copyAgent = vi.fn();
    const rename = vi.fn();
    const reload = vi.fn();
    const closeRight = vi.fn();
    const upper = render(
      <QueryClientProvider client={queryClient}>
        <CoreRegistriesProvider>
          <div style={TOP_RAIL_TEST_STYLE}>
            <WorkspaceDesktopTabsRow
              paneId={paneId}
              ownsKeyboardShortcuts={false}
              tabs={items}
              workspace={parentWorkspaceRef}
              setHoveredCloseTabKey={ignoreTabAction}
              onNavigateTab={ignoreTabAction}
              onCloseTab={ignoreTabAction}
              onCopyResumeCommand={ignoreTabAction}
              onCopyAgentId={copyAgent}
              onCopyTerminalId={ignoreTabAction}
              onReloadAgent={reload}
              onRenameTab={rename}
              onCloseTabsToLeft={ignoreTabAction}
              onCloseTabsToRight={closeRight}
              onCloseOtherTabs={ignoreTabAction}
              onCreateNewTab={ignoreTabAction}
              onReorderTabs={ignoreTabAction}
              focusModeEnabled={false}
              onExitFocusMode={ignoreTabAction}
            />
          </div>
        </CoreRegistriesProvider>
      </QueryClientProvider>,
    );
    const top = page.getByTestId(`workspace-tab-${buildDeterministicWorkspaceTabId(tabA)}`);
    const sidebar = page.getByTestId("sidebar-lead-host:lead-a");
    const topMenu = `workspace-tab-context-${exactTab.tabId}`;
    const leadMenu = "sidebar-lead-context-menu-host:lead-a";
    await top.click({ button: "right" });
    const expected = await readContextMenuRows(topMenu);
    expect(expected.map((item) => item.label)).toEqual([
      "재개 명령 복사",
      expect.stringMatching(/^에이전트 ID 복사\s*lead-a$/),
      "이름 변경",
      "왼쪽 탭 닫기",
      "오른쪽 탭 닫기",
      "다른 탭 닫기",
      "에이전트 다시 로드",
      testI18n.t("assistantLifecycle.archive"),
      testI18n.t("sessionRecordDeletion.title"),
      "닫기",
    ]);
    expect(expected[3].disabled).toBe(true);
    expect(expected[4].disabled).toBe(false);
    expect(expected[8].icon).toBe("Trash");
    const deletionItem = testElement(document.body, topMenu).querySelectorAll("[role=menuitem]")[8];
    const label = Array.from(deletionItem.querySelectorAll<HTMLElement>("*")).find(
      (node) => node.children.length === 0 && node.textContent?.trim() === expected[8].label,
    );
    expect(label).toBeDefined();
    expect(expected[8].iconColor).toBeTruthy();
    const normalize = document.createElement("span");
    normalize.style.color = expected[8].iconColor!;
    document.body.append(normalize);
    expect(getComputedStyle(normalize).color).toBe(getComputedStyle(label!).color);
    normalize.remove();
    expect(expected[8].iconColor).not.toBe(expected[9].iconColor);
    expect(expected[9].icon).toBe("X");
    await userEvent.keyboard("{Escape}");
    await sidebar.click({ button: "right" });
    expect(await readContextMenuRows(leadMenu)).toEqual(expected);
    await page.getByTestId(`${leadMenu}-copy-agent-id`).click();
    expect(copyAgent).toHaveBeenCalledExactlyOnceWith("lead-a");
    await sidebar.click({ button: "right" });
    await page.getByTestId(`${leadMenu}-rename`).click();
    expect(rename).toHaveBeenCalledExactlyOnceWith(exactTab);
    await sidebar.click({ button: "right" });
    await page.getByTestId(`${leadMenu}-close-after`).click();
    expect(closeRight).toHaveBeenCalledExactlyOnceWith(exactTab.tabId);
    await sidebar.click({ button: "right" });
    await page.getByTestId(`${leadMenu}-reload-agent`).click();
    expect(reload).toHaveBeenCalledExactlyOnceWith("lead-a");
    expect(actions.removeLead).not.toHaveBeenCalled();
    expect(actions.navigate).not.toHaveBeenCalled();
    await sidebar.click({ button: "right" });
    await page.getByTestId("sidebar-lead-delete-session-host:lead-a").click();
    expect(actions.removeLead).toHaveBeenCalledExactlyOnceWith("host", "lead-a", "parent");
    actions.removeLead.mockClear();
    await top.click({ button: "right" });
    await page.getByTestId(`${topMenu}-delete-agent`).click();
    expect(actions.removeLead).toHaveBeenCalledExactlyOnceWith("host", "lead-a", "parent");
    actions.removeLead.mockClear();
    upper.unmount();
    await sidebar.click({ button: "right" });
    const fallback = await readContextMenuRows(leadMenu);
    expect(fallback.map((item) => item.label)).toEqual(expected.map((item) => item.label));
    for (const index of [2, 3, 4, 5, 9]) expect(fallback[index].disabled).toBe(true);
    expect(fallback[0].disabled).toBe(false);
    expect(fallback[8].icon).toBe("Trash");
    expect(fallback[7].icon).toBe("Archive");
    actions.confirmArchive.mockResolvedValueOnce(false);
    await page.getByTestId(leadMenu + "-archive-agent").click();
    expect(actions.archiveLead).not.toHaveBeenCalled();
    await sidebar.click({ button: "right" });
    actions.confirmArchive.mockResolvedValueOnce(true);
    actions.archiveLead.mockResolvedValueOnce({
      agentIds: ["lead-a", "a-continuation"],
      error: null,
    });
    await page.getByTestId(leadMenu + "-archive-agent").click();
    await vi.waitFor(() =>
      expect(actions.archiveLead).toHaveBeenCalledExactlyOnceWith("lead-a", "archive"),
    );
    expect(actions.removeLead).not.toHaveBeenCalled();
    await sidebar.click({ button: "right" });
    await page.getByTestId("sidebar-lead-delete-session-host:lead-a").click();
    expect(actions.removeLead).toHaveBeenCalledExactlyOnceWith("host", "lead-a", "parent");
    expect(actions.remove).not.toHaveBeenCalled();
  });
  it("hides archives without workers even when their room lead is valid or missing", async () => {
    const { container, archive, redraw } = await mountLeads(320);
    const archiveFixture = {
      name: "Previously archived task",
      workspacePurpose: "task" as const,
      archivedAt: "2026-11-14T00:00:00Z",
      agentId: null,
      sessionCount: 0,
    };
    const owner = {
      serverId: "host",
      roomWorkspaceId: "parent",
      logicalId: "logical-a",
      anchorAgentId: "lead-a",
    };
    archive.push(
      { ...archiveFixture, workspaceId: "owned-archive", leadAssociation: owner },
      { ...archiveFixture, workspaceId: "unassigned-archive" },
    );
    redraw();
    expect(container.querySelector('[data-testid="sidebar-room-recovery-host:parent"]')).toBeNull();
    for (const id of ["owned-archive", "unassigned-archive"]) {
      expect(
        container.querySelector(`[data-testid="sidebar-archived-sub-session-host:${id}"]`),
      ).toBeNull();
      expect(
        container.querySelector(`[data-testid="sidebar-ownership-review-host:${id}"]`),
      ).toBeNull();
    }
    expect(
      container.querySelector('[data-testid^="sidebar-archived-task-history-toggle-"]'),
    ).toBeNull();
    for (const id of ["lead-a", "lead-b"]) {
      expect(testElement(container, `sidebar-lead-host:${id}`)).toBeTruthy();
    }
    expect(
      archive.find((record) => record.workspaceId === "owned-archive")?.leadAssociation,
    ).toEqual(owner);
  });

  it("does not leave ownership badges for missing rows or stale source projections", async () => {
    const { container, records, missingEntries, emptyRows, redraw } = await mountLeads(
      320,
      false,
      true,
    );
    // The list can retain an old placement after its corresponding entry left.
    missingEntries.add("unknown-workspace");
    records.push({ ...entry("hidden-by-renderer", "done"), sessionCount: 1 });
    emptyRows.add("hidden-by-renderer");
    // The live directory already knows this is a source folder, even if the sidebar
    // projection has not caught up yet.
    const index = records.findIndex((item) => item.workspaceId === "room-source");
    const old = records[index]!;
    records[index] = { ...old, workspacePurpose: undefined, leadAssociation: undefined };
    act(() => {
      useSessionStore.getState().setWorkspaces(
        "host",
        new Map([
          [
            "room-source",
            {
              ...baseWorkspace,
              id: "room-source",
              workspacePurpose: "source",
              leadAssociation: old.leadAssociation,
            },
          ],
        ]),
      );
      redraw();
    });
    for (const id of ["unknown-workspace", "hidden-by-renderer", "room-source"]) {
      expect(
        container.querySelector(`[data-testid="sidebar-ownership-review-host:${id}"]`),
      ).toBeNull();
    }
    expect(testElement(container, "sidebar-ownership-review-host:unknown-zero")).toBeTruthy();
    expect(testElement(container, "sidebar-room-workspace-unknown-zero")).toBeTruthy();
  });

  it("keeps each lead's Done toggle and deletion target list independent", async () => {
    const { container } = await mountLeads(320, false, true);
    expect(
      testElement(container, "sidebar-sub-sessions-done-toggle-host:parent:lead:logical-a")
        .textContent,
    ).toBe("Done (2)");
    expect(
      testElement(container, "sidebar-sub-sessions-done-toggle-host:parent:lead:logical-b")
        .textContent,
    ).toBe("Done (1)");
    act(() =>
      testElement(container, "sidebar-sub-sessions-done-toggle-host:parent:lead:logical-b").click(),
    );
    expect(testElement(container, "row-owned-b")).toBeTruthy();
    expect(container.querySelector('[data-testid="row-owned-1"]')).toBeNull();
    expect(actions.bulkScopes).toHaveBeenCalledWith("host", "parent", ["owned-b"]);
    expect(
      container.querySelector('[data-testid="sidebar-sub-sessions-done-toggle-host:parent"]'),
    ).toBeNull();
    const recovery = testElement(container, "sidebar-room-recovery-host:parent");
    expect(recovery.textContent).not.toContain("need their lead or workspace purpose");
    expect(testElement(recovery, "sidebar-room-workspace-unknown-workspace")).toBeTruthy();
    expect(testElement(recovery, "sidebar-room-workspace-unknown-zero").textContent).not.toContain(
      "Review needed",
    );
    expect(testElement(recovery, "sidebar-ownership-review-host:unknown-zero")).toBeTruthy();
    expect(testElement(recovery, "sidebar-room-workspace-unknown-zero").textContent).not.toContain(
      "Not started",
    );
    for (const id of ["unknown-history", "known-agent-zero"]) {
      expect(
        recovery.querySelector(`[data-testid="sidebar-archived-sub-session-host:${id}"]`),
      ).toBeNull();
      expect(
        recovery.querySelector(`[data-testid="sidebar-ownership-review-host:${id}"]`),
      ).toBeNull();
    }
    expect(recovery.textContent).not.toContain("Workspace history");
    expect(recovery.textContent).not.toContain("Room workspaces");
    expect(
      container.querySelector(
        '[data-testid="sidebar-archived-sub-session-host:empty-preparation"]',
      ),
    ).toBeNull();
  });
  it("removes only the explicit planned item through its scoped lifecycle boundary", async () => {
    const { container } = await mountLeads();
    act(() => testElement(container, "sidebar-planned-remove-avatar-source").click());
    expect(actions.remove).toHaveBeenCalledExactlyOnceWith("host", "avatar-source");
    expect(actions.navigate).not.toHaveBeenCalled();
    expect(
      testElement(container, "sidebar-sub-sessions-done-toggle-host:parent:lead:logical-a")
        .textContent,
    ).toBe("Done (2)");
  });
  it("keeps ordinary empty project workspaces and preparation history visible", async () => {
    const { container } = await mountLeads(320, false, false, false);
    for (const id of ["room-source", "lab-source", "avatar-source"])
      expect(testElement(container, `row-${id}`)).toBeTruthy();
    expect(testElement(container, "sidebar-workspace-history-toggle-host:parent").textContent).toBe(
      "Workspace history (2)",
    );
    expect(container.querySelector('[data-testid="sidebar-room-leads-host:parent"]')).toBeNull();
  });
  it("keeps shared source activity with its explicit parent while omitting its integration workspace row", async () => {
    const { container, records, redraw } = await mountLeads(320, true);
    records[0] = { ...records[0]!, statusBucket: "done" };
    const index = records.findIndex((item) => item.workspaceId === "room-source");
    records[index] = {
      ...records[index]!,
      sessionCount: 1,
      statusBucket: "running",
      leadAssociation: {
        serverId: "host",
        roomWorkspaceId: "parent",
        logicalId: "logical-b",
        anchorAgentId: "lead-b",
      },
    };
    act(() => redraw());
    const a = testElement(container, "sidebar-sub-sessions-host:parent:lead:logical-a");
    const b = testElement(container, "sidebar-sub-sessions-host:parent:lead:logical-b");
    expect(testElement(a, "sidebar-lead-work-host:shared-child")).toBeTruthy();
    expect(b.querySelector('[data-testid="sidebar-lead-work-host:shared-child"]')).toBeNull();
    expect(testElement(container, "sidebar-lead-work-status-lead-a:running")).toBeTruthy();
    expect(
      container.querySelector('[data-testid="sidebar-lead-work-status-lead-b:running"]'),
    ).toBeNull();
    expect(testElement(container, "sidebar-lead-work-status-lead-a:running").textContent).toBe("3");
    expect(testElement(container, "sidebar-lead-work-status-lead-b:done").textContent).toBe("1");
    expect(container.querySelectorAll('[data-testid="row-room-source"]')).toHaveLength(0);
    expect(a.querySelector('[data-testid="row-room-source"]')).toBeNull();
    expect(b.querySelector('[data-testid="row-room-source"]')).toBeNull();
    patchLead("shared-child", {
      status: "idle",
      requiresAttention: true,
      attentionReason: "finished",
    });
    expect(testElement(container, "sidebar-lead-work-status-lead-a:attention")).toBeTruthy();
    expect(
      container.querySelector('[data-testid="sidebar-lead-work-status-lead-b:attention"]'),
    ).toBeNull();
  });
  it("highlights only the focused child in the active room and archives that exact agent", async () => {
    await mountLeads(420, true);
    const child = page.getByTestId("sidebar-lead-work-host:shared-child");
    // Inactive workspace tabs must not select a sidebar child in the visible workspace.
    await child.click();
    await expect.element(child).toHaveAttribute("aria-selected", "false");
    patchLead("shared-child", { workspaceId: "parent" });
    await child.click();
    await expect.element(child).toHaveAttribute("aria-selected", "true");
    await expect
      .element(page.getByTestId("sidebar-lead-host:lead-a"))
      .toHaveAttribute("aria-selected", "false");

    await page.getByTestId("sidebar-lead-work-archive-host:shared-child").click();
    expect(actions.archiveSubagent).toHaveBeenCalledExactlyOnceWith({
      serverId: "host",
      agentId: "shared-child",
    });
    expect(actions.removeLead).not.toHaveBeenCalled();
  });

  it("puts Delete in the completed child's context menu, not the running child's", async () => {
    const { container } = await mountLeads(420, true);
    const child = page.getByTestId("sidebar-lead-work-host:shared-child");
    const deletion = page.getByTestId("sidebar-lead-work-menu-delete-host:shared-child");
    await child.click({ button: "right" });
    await expect
      .element(page.getByTestId("sidebar-lead-work-menu-host:shared-child"))
      .toBeVisible();
    await expect.element(deletion).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");

    patchLead("shared-child", {
      status: "closed",
      requiresAttention: false,
      turn: { phase: "idle", cancellationRequestId: null },
    });
    act(() =>
      testElement(container, "sidebar-sub-sessions-done-toggle-host:parent:lead:logical-a").click(),
    );
    await child.click({ button: "right" });
    await expect.element(deletion).toBeVisible();
    expect(actions.removeLead).not.toHaveBeenCalled();
    await deletion.click();
    expect(actions.removeLead).toHaveBeenCalledExactlyOnceWith(
      "host",
      "shared-child",
      "room-source",
    );
    expect(actions.navigate).not.toHaveBeenCalled();
    expect(actions.archiveSubagent).not.toHaveBeenCalled();
  });

  it("offers record deletion on a completed direct child, not a running child or its lead", async () => {
    const { container } = await mountLeads(320, true);
    const id = "sidebar-lead-work-delete-host:shared-child";
    expect(container.querySelector(`[data-testid="${id}"]`)).toBeNull();
    patchLead("shared-child", {
      status: "closed",
      requiresAttention: false,
      turn: { phase: "idle", cancellationRequestId: null },
    });
    act(() =>
      testElement(container, "sidebar-sub-sessions-done-toggle-host:parent:lead:logical-a").click(),
    );
    act(() => testElement(container, id).click());
    expect(actions.removeLead).toHaveBeenCalledExactlyOnceWith(
      "host",
      "shared-child",
      "room-source",
    );
    expect(actions.navigate).not.toHaveBeenCalled();
  });

  it("keeps actual work under its intended lead when another lead prepared its workspace", async () => {
    const { container, records, redraw } = await mountLeads(320, true);
    const index = records.findIndex((item) => item.workspaceId === "room-source");
    records[index] = {
      ...records[index]!,
      workspacePurpose: "task",
      sessionCount: 1,
      statusBucket: "running",
      leadAssociation: {
        serverId: "host",
        roomWorkspaceId: "parent",
        logicalId: "logical-b",
        anchorAgentId: "lead-b",
      },
    };
    act(() => {
      redraw();
    });
    const a = testElement(container, "sidebar-sub-sessions-host:parent:lead:logical-a");
    const b = testElement(container, "sidebar-sub-sessions-host:parent:lead:logical-b");
    expect(testElement(a, "sidebar-lead-work-host:shared-child")).toBeTruthy();
    expect(b.querySelector('[data-testid="sidebar-lead-work-host:shared-child"]')).toBeNull();
    expect(testElement(b, "row-room-source")).toBeTruthy();
    expect(a.querySelector('[data-testid="row-room-source"]')).toBeNull();
    expect(testElement(container, "sidebar-lead-work-status-lead-b:running")).toBeTruthy();
    expect(container.querySelectorAll('[data-testid="row-room-source"]')).toHaveLength(1);
  });
  it.each([220, 280, 320])(
    "centers standalone provider and child indicators at %ipx",
    async (width) => {
      const { container } = await mountLeads(width, true);
      patchLead("a-continuation", {
        status: "running",
        turn: {
          phase: "open",
          turnId: "geometry",
          startedAt: new Date(),
          cancellationRequestId: null,
        },
      });
      const title = testElement(container, "sidebar-lead-host:lead-a");
      const center = title.getBoundingClientRect().top + title.getBoundingClientRect().height / 2;
      const provider = testElement(container, "sidebar-lead-status-lead-a:running");
      const work = testElement(container, "sidebar-lead-work-status-lead-a:running");
      const providerRing = provider.querySelector('[role="progressbar"]');
      const childRing = work.querySelector('[role="progressbar"]');
      if (!providerRing || !childRing || !work.firstElementChild)
        throw new Error("Missing row indicators");
      for (const item of [providerRing, childRing, work.firstElementChild]) {
        const bounds = item.getBoundingClientRect();
        expect(Math.abs(bounds.top + bounds.height / 2 - center)).toBeLessThanOrEqual(1);
      }
      const count = work.firstElementChild.getBoundingClientRect();
      const icon = childRing.getBoundingClientRect();
      expect(icon.left - count.right).toBeGreaterThanOrEqual(2);
      expect(icon.left - count.right).toBeLessThanOrEqual(10);
      expect(work.getBoundingClientRect().right).toBeLessThanOrEqual(
        container.getBoundingClientRect().right + 1,
      );
    },
  );

  it("retains closed lead status after segment cache eviction while the current lead follows its active segment", async () => {
    const current = conversation("logical-current", ["lead-current", "current-continuation"]);
    const { container, queryClient } = await mountLeads(320, false, false, true, [
      leadA,
      leadB,
      current,
    ]);
    patchLead("lead-a", { status: "closed" });
    patchLead("a-continuation", { status: "closed" });
    patchLead("lead-b", { status: "closed" });
    patchLead("current-continuation", {
      status: "running",
      turn: {
        phase: "open",
        turnId: "current",
        startedAt: new Date(),
        cancellationRequestId: null,
      },
    });
    const roomQuery = queryClient
      .getQueryCache()
      .findAll({ queryKey: ["roomLeads", "host", "parent"] })[0]!;
    const retained = roomQuery.state.data;
    act(() => queryClient.removeQueries({ queryKey: [ASSISTANT_CONVERSATION_QUERY_ROOT, "host"] }));
    expect(
      queryClient.getQueriesData({ queryKey: [ASSISTANT_CONVERSATION_QUERY_ROOT, "host"] }),
    ).toHaveLength(0);
    expect(roomQuery.state.data).toBe(retained);
    expect(retained).toHaveLength(3);
    for (const id of ["lead-a", "lead-b"]) {
      expect(
        testElement(container, `sidebar-lead-host:${id}`).querySelector('[role="progressbar"]'),
      ).toBeNull();
      expect(container.querySelector(`[data-testid^="sidebar-lead-status-${id}:"]`)).toBeNull();
    }
    expect(testElement(container, "sidebar-lead-status-lead-current:running")).toBeTruthy();
    await act(async () =>
      queryClient.setQueryData<AssistantConversation[]>(roomQuery.queryKey, [
        leadA,
        leadB,
        { ...current, activeAgentId: "lead-current" },
      ]),
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid^="sidebar-lead-status-lead-current:"]'),
      ).toBeNull(),
    );
    await act(async () => queryClient.setQueryData(roomQuery.queryKey, retained));
    await waitFor(() =>
      expect(testElement(container, "sidebar-lead-status-lead-current:running")).toBeTruthy(),
    );
    patchLead("lead-current", { status: "running" });
    patchLead("current-continuation", {
      status: "idle",
      turn: { phase: "idle", cancellationRequestId: null },
      requiresAttention: true,
      attentionReason: "finished",
    });
    expect(testElement(container, "sidebar-lead-status-lead-current:attention")).toBeTruthy();
    expect(
      testElement(container, "sidebar-lead-host:lead-current").querySelector(
        '[role="progressbar"]',
      ),
    ).toBeNull();
    patchLead("current-continuation", {
      archivedAt: new Date(),
      requiresAttention: false,
      attentionReason: null,
    });
    expect(
      container.querySelector('[data-testid^="sidebar-lead-status-lead-current:"]'),
    ).toBeNull();
    const agents = new Map(useSessionStore.getState().sessions.host!.agents);
    agents.delete("current-continuation");
    act(() => useSessionStore.getState().setAgents("host", agents));
    await waitFor(() =>
      expect(testElement(container, "sidebar-lead-status-lead-current:loading")).toBeTruthy(),
    );
  });

  it("shows active provider state separately from delegated work, even when collapsed", async () => {
    const { container } = await mountLeads(300, true);
    expect(container.querySelector('[data-testid="sidebar-lead-status-lead-a:done"]')).toBeNull();
    expect(testElement(container, "sidebar-lead-work-status-lead-a:running")).toBeTruthy();
    expect(testElement(container, "sidebar-lead-work-host:shared-child").textContent).toBe(
      baseAgent.title,
    );
    expect(container.querySelector('[data-testid="row-room-source"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-lead-status-lead-b:done"]')).toBeNull();
    act(() => testElement(container, "sidebar-lead-toggle-host:lead-a").click());
    patchLead("a-continuation", {
      status: "running",
      turn: { phase: "open", turnId: "turn", startedAt: new Date(), cancellationRequestId: null },
    });
    expect(testElement(container, "sidebar-lead-status-lead-a:running")).toBeTruthy();
    expect(container.querySelector('[data-testid="sidebar-lead-status-lead-b:done"]')).toBeNull();
    await page.screenshot({ element: container });
    patchLead("a-continuation", {
      status: "idle",
      turn: { phase: "idle", cancellationRequestId: null },
      requiresAttention: true,
      attentionReason: "finished",
    });
    expect(testElement(container, "sidebar-lead-status-lead-a:attention")).toBeTruthy();
    patchLead("a-continuation", { requiresAttention: true, attentionReason: "permission" });
    expect(testElement(container, "sidebar-lead-status-lead-a:needs_input")).toBeTruthy();
    patchLead("a-continuation", { requiresAttention: true, attentionReason: "error" });
    expect(testElement(container, "sidebar-lead-status-lead-a:failed")).toBeTruthy();
    patchLead("a-continuation", { requiresAttention: true, attentionReason: "finished" });
    patchLead("lead-a", { status: "running" });
    expect(testElement(container, "sidebar-lead-status-lead-a:attention")).toBeTruthy();
    removeActiveSegment();
    await waitFor(() =>
      expect(testElement(container, "sidebar-lead-status-lead-a:loading")).toBeTruthy(),
    );
  });
});

function DescriptorProbe({ serverId, agentId }: { serverId: string; agentId: string }) {
  const cachedConversation = useCachedAssistantConversation(serverId, agentId);
  const anchorId = cachedConversation?.segments[0]?.agentId ?? agentId;
  const descriptor = useAgentDescriptor(
    { kind: "agent", agentId: anchorId },
    { serverId, conversation: cachedConversation },
  );
  return (
    <output data-testid="descriptor-probe">{`${descriptor.label}|${descriptor.statusBucket}`}</output>
  );
}

function ConversationProbe({ serverId, agentId }: { serverId: string; agentId: string }) {
  const query = useAssistantConversation(serverId, agentId);
  return (
    <output data-testid="conversation-probe">
      {`${query.status}|${query.data?.activeAgentId ?? ""}|${query.error?.message ?? ""}`}
    </output>
  );
}

function queryAgents(serverId: string) {
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null);
  store.setAgents(
    serverId,
    new Map(
      ["lead-a", "a-continuation", "lead-b"].map((id) => [
        id,
        {
          ...baseAgent,
          id,
          serverId,
          workspaceId: "parent",
          title: `${serverId} ${id}`,
          labels: { "paseo.role": "assistant" },
          status: "idle" as const,
          requiresAttention: false,
          attentionReason: null,
          pendingPermissions: [],
        },
      ]),
    ),
  );
}

describe("logical conversation cache readers", () => {
  it("keeps the live screen refetchable when a descriptor mounts after its fetch", async () => {
    useSessionStore.setState({ sessions: {}, agentLastActivity: new Map() });
    queryAgents("host");
    actions.getConversation.mockReset().mockResolvedValue({ conversation: leadA, error: null });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const draw = (descriptor: boolean, active = true) => (
      <QueryClientProvider client={client}>
        <RetainedPanelActivity active={active}>
          <ConversationProbe serverId="host" agentId="lead-a" />
          {descriptor && <DescriptorProbe serverId="host" agentId="lead-a" />}
        </RetainedPanelActivity>
      </QueryClientProvider>
    );
    const view = render(draw(false));
    await waitFor(() =>
      expect(view.getByTestId("conversation-probe").textContent).toBe("success|a-continuation|"),
    );
    const key = [ASSISTANT_CONVERSATION_QUERY_ROOT, "host", "lead-a"];
    view.rerender(draw(true));
    const options = client.getQueryCache().find({ queryKey: key, exact: true })!.options;
    expect(options.queryFn).toBeTypeOf("function");
    expect(options.meta?.serverDataPolicy).toEqual({ class: "fetch", dataShape: "value" });
    await act(async () => {
      await expect(
        client.invalidateQueries(
          { queryKey: [ASSISTANT_CONVERSATION_QUERY_ROOT, "host", "lead-a"] },
          { throwOnError: true },
        ),
      ).resolves.toBeUndefined();
    });
    expect(actions.getConversation).toHaveBeenCalledTimes(2);
    expect(view.getByTestId("conversation-probe").textContent).toBe("success|a-continuation|");
    view.rerender(draw(true, false));
    await act(async () => client.invalidateQueries({ queryKey: key }));
    expect(actions.getConversation).toHaveBeenCalledTimes(2);
    view.rerender(draw(false));
    await waitFor(() => expect(actions.getConversation).toHaveBeenCalledTimes(3));
    view.rerender(draw(true));
    await act(async () => client.invalidateQueries({ queryKey: key }, { throwOnError: true }));
    expect(actions.getConversation).toHaveBeenCalledTimes(4);
    expect(view.getByTestId("conversation-probe").textContent).toBe("success|a-continuation|");
    view.unmount();
    client.clear();
  });

  it("does not register a fetching query when descriptors mount before the screen", async () => {
    useSessionStore.setState({ sessions: {}, agentLastActivity: new Map() });
    queryAgents("host");
    actions.getConversation.mockReset().mockResolvedValue({ conversation: leadA, error: null });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const draw = (screen: boolean) => (
      <QueryClientProvider client={client}>
        <DescriptorProbe serverId="host" agentId="lead-a" />
        <DescriptorProbe serverId="host" agentId="a-continuation" />
        {screen && <ConversationProbe serverId="host" agentId="lead-a" />}
      </QueryClientProvider>
    );
    const view = render(draw(false));
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(actions.getConversation).not.toHaveBeenCalled();
    view.rerender(draw(true));
    await waitFor(() =>
      expect(view.getByTestId("conversation-probe").textContent).toBe("success|a-continuation|"),
    );
    await act(async () => client.invalidateQueries({}, { throwOnError: true }));
    expect(actions.getConversation).toHaveBeenCalledTimes(2);
    expect(client.getQueryCache().getAll()).toHaveLength(1);
    view.unmount();
    client.clear();
  });

  it("follows exact host, segment and query client changes without stale status or query options", async () => {
    useSessionStore.setState({ sessions: {}, agentLastActivity: new Map() });
    queryAgents("host");
    queryAgents("other-host");
    actions.getConversation.mockReset();
    patchLead("a-continuation", { status: "running" });
    const client = new QueryClient();
    const replacement = new QueryClient();
    await cacheAssistantConversation(client, "host", leadA);
    await cacheAssistantConversation(client, "other-host", leadB);
    await cacheAssistantConversation(replacement, "host", leadB);
    const cachedQuery = client.getQueryCache().find({
      queryKey: [ASSISTANT_CONVERSATION_QUERY_ROOT, "host", "a-continuation"],
      exact: true,
    })!;
    const cachedOptions = cachedQuery.options;
    const draw = (current: QueryClient, serverId: string, agentId: string) => (
      <QueryClientProvider client={current}>
        <DescriptorProbe serverId={serverId} agentId={agentId} />
      </QueryClientProvider>
    );
    const view = render(draw(client, "host", "a-continuation"));
    expect(cachedQuery.options).toBe(cachedOptions);
    expect(view.getByTestId("descriptor-probe").textContent).toBe("host lead-a|running");
    patchLead("lead-a", { title: "Renamed canonical lead" });
    expect(view.getByTestId("descriptor-probe").textContent).toBe("Renamed canonical lead|running");
    patchLead("a-continuation", {
      status: "idle",
      requiresAttention: true,
      attentionReason: "permission",
    });
    expect(view.getByTestId("descriptor-probe").textContent).toBe(
      "Renamed canonical lead|needs_input",
    );
    view.rerender(draw(client, "other-host", "lead-b"));
    expect(view.getByTestId("descriptor-probe").textContent).toBe("other-host lead-b|done");
    await act(async () =>
      cacheAssistantConversation(client, "host", conversation("next", ["lead-a", "lead-b"])),
    );
    expect(view.getByTestId("descriptor-probe").textContent).toBe("other-host lead-b|done");
    view.rerender(draw(replacement, "host", "lead-b"));
    expect(view.getByTestId("descriptor-probe").textContent).toBe("host lead-b|done");
    act(() =>
      replacement.removeQueries({
        queryKey: [ASSISTANT_CONVERSATION_QUERY_ROOT, "host", "lead-b"],
        exact: true,
      }),
    );
    expect(view.getByTestId("descriptor-probe").textContent).toBe("host lead-b|done");
    await act(async () =>
      cacheAssistantConversation(
        replacement,
        "host",
        conversation("continued", ["lead-a", "a-continuation", "lead-b"]),
      ),
    );
    expect(view.getByTestId("descriptor-probe").textContent).toBe("Renamed canonical lead|done");
    expect(actions.getConversation).not.toHaveBeenCalled();
    view.unmount();
    client.clear();
    replacement.clear();
  });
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

it("automatically removes official retired work on directory update despite unread attention without selection", async () => {
  const { container, records } = await mountLeads(320, true);
  const proof = { ...retiredJournal, workspaceId: "owned-1" };
  const worker = {
    ...baseAgent,
    id: "unread-worker",
    serverId: "host",
    workspaceId: "owned-1",
    status: "idle" as const,
    requiresAttention: true,
    attentionReason: "finished" as const,
    labels: { "paseo.parent-agent-id": "lead-a", "paseo.parent-server-id": "host" },
  };
  await act(async () => {
    useSessionStore
      .getState()
      .setAgents(
        "host",
        new Map([...useSessionStore.getState().sessions.host!.agents, [worker.id, worker]]),
      );
    useSessionStore.getState().setWorkspaces(
      "host",
      new Map([
        [
          "owned-1",
          {
            ...baseWorkspace,
            id: "owned-1",
            workspacePurpose: "task",
            taskFinalization: { ...proof, phase: "pending" },
          },
        ],
      ]),
    );
  });
  expect(testElement(container, "row-owned-1")).toBeTruthy();
  const statusBefore = container.querySelector(
    '[data-testid^="sidebar-lead-work-status-lead-a:"]',
  )!;
  const countBefore = Number(statusBefore.textContent!.match(/\d+/)![0]);
  await act(async () =>
    useSessionStore
      .getState()
      .setWorkspaces(
        "host",
        new Map([
          [
            "owned-1",
            { ...baseWorkspace, id: "owned-1", workspacePurpose: "task", taskFinalization: proof },
          ],
        ]),
      ),
  );
  await waitFor(() => expect(container.querySelector('[data-testid="row-owned-1"]')).toBeNull());
  expect(useSessionStore.getState().sessions.host!.agents.get(worker.id)?.requiresAttention).toBe(
    true,
  );
  expect(
    container.querySelector('[data-testid="sidebar-lead-work-status-lead-a:attention"]'),
  ).toBeNull();
  const after = container.querySelector('[data-testid^="sidebar-lead-work-status-lead-a:"]')!;
  expect(Number(after.textContent!.match(/\d+/)![0])).toBe(countBefore - 1);
  expect(records[0]!.taskFinalization).toBeUndefined();
  expect(actions.navigate).not.toHaveBeenCalled();
  expect(actions.prepareTimeline).not.toHaveBeenCalled();
});

const archivedDirectory = {
  serverId: "host",
  parentWorkspaceId: "parent",
  leadAgentId: "lead-a",
  source: { id: "parent", name: "Synthetic source", directory: "/synthetic/source" },
  archivedHelpers: Array.from({ length: 5 }, (_, index) => ({
    id: `retired-agent-${index}`,
    workspaceId: `retired-workspace-${index}`,
    title: `Fixture retired agent ${index}`,
    archivedAt: "2026-11-13T17:08:35.811Z",
    status: "idle" as const,
  })),
  archivedSubSessions: Array.from({ length: 5 }, (_, index) => ({
    workspaceId: `retired-workspace-${index}`,
    agentId: `retired-agent-${index}`,
    name: `Fixture retired task ${index}`,
    archivedAt: "2026-11-13T17:08:35.811Z",
    workspacePurpose: "preparation" as const,
    sessionCount: 0,
  })),
};

it("does not surface retired tasks as live Completed work using synthetic directory metadata", async () => {
  await testI18n.changeLanguage("en");
  const { serverId, parentWorkspaceId, leadAgentId } = archivedDirectory;
  useSessionStore.setState({ sessions: {}, agentLastActivity: new Map() });
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null);
  store.setAgents(
    serverId,
    new Map([
      [
        leadAgentId,
        {
          ...baseAgent,
          serverId,
          id: leadAgentId,
          workspaceId: parentWorkspaceId,
          title: "Lead agent",
          labels: { "paseo.role": "assistant" },
        },
      ],
    ]),
  );
  store.setAgents(
    serverId,
    (previous) =>
      new Map([
        ...previous,
        ...archivedDirectory.archivedHelpers.map(
          (helper) =>
            [
              helper.id,
              {
                ...baseAgent,
                serverId,
                ...helper,
                archivedAt: new Date(helper.archivedAt),
                status: helper.status as typeof baseAgent.status,
              },
            ] as const,
        ),
      ]),
  );
  store.setWorkspaces(
    serverId,
    new Map([
      [
        archivedDirectory.source.id,
        { ...baseWorkspace, ...archivedDirectory.source, workspacePurpose: "source" },
      ],
    ]),
  );
  const actualConversation: AssistantConversation = {
    logicalId: "fixture-archived-conversation",
    activeAgentId: leadAgentId,
    activeWorkspaceId: parentWorkspaceId,
    segments: [
      {
        agentId: leadAgentId,
        workspaceId: parentWorkspaceId,
        provider: "codex",
        model: null,
        createdAt: "2026-11-13T17:08:35.811Z",
      },
    ],
  };
  actions.getConversation.mockResolvedValue({ conversation: actualConversation, error: null });
  const archives = archivedDirectory.archivedSubSessions as unknown as NonNullable<
    SidebarWorkspaceEntry["archivedSubSessions"]
  >;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <SidebarRoomLeads
        serverId={serverId}
        workspaceId={parentWorkspaceId}
        archivedSubSessions={archives}
      />
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(
      container.querySelector(`[data-testid="sidebar-lead-${serverId}:${leadAgentId}"]`),
    ).not.toBeNull(),
  );
  const toggle = testElement(container, `sidebar-lead-toggle-${serverId}:${leadAgentId}`);
  if (toggle.getAttribute("aria-expanded") !== "true") act(() => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector('[data-testid^="sidebar-sub-sessions-done-toggle-"]')).toBeNull();
  expect(container.querySelector('[data-testid^="sidebar-lead-work-status-"]')).toBeNull();
  for (const helper of archivedDirectory.archivedHelpers)
    expect(container.textContent).not.toContain(helper.title);
  for (const item of archives) {
    expect(
      container.querySelector(
        `[data-testid="sidebar-archived-sub-session-${serverId}:${item.workspaceId}"]`,
      ),
    ).toBeNull();
    expect(
      container.querySelector(
        `[data-testid="sidebar-ownership-review-${serverId}:${item.workspaceId}"]`,
      ),
    ).toBeNull();
  }
  expect(actions.navigate).not.toHaveBeenCalled();
  queryClient.clear();
});

const parentWorkspaceRef = { serverId: "host", workspaceId: "parent", key: "host:parent" };
