import React, { useSyncExternalStore } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { page, userEvent } from "vitest/browser";
import { afterEach, expect, it, vi } from "vitest";
import { PROJECT_LEAD_LINKS_KEY } from "@getpaseo/protocol/project-lead-links";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { agent as agentFixture } from "@/plugins/client-state/fixtures";
import { useSessionStore, type Agent } from "@/stores/session-store";
import type { PendingPermission } from "@/types/shared";
import { linkedLeadActivity } from "./linked-activity";
import { ProjectLeadsTrack } from "./track";

const runtime = vi.hoisted(() => ({
  connected: true,
  roster: vi.fn(() => [] as unknown[]),
  listeners: new Set<() => void>(),
  demands: vi.fn(() => () => {}),
  navigate: vi.fn(),
  showToast: vi.fn(() => () => runtime.dismissToast()),
  dismissToast: vi.fn(),
}));
vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => null,
  useHosts: () => [],
  useHostRuntimeSnapshot: () => null,
  useHostRuntimeConnectionStatus: () => "online",
  useHostRuntimeConnectionStatuses: () => ({}),
  useHostRuntimeIsDirectoryLoading: () => false,
  useHostRegistryLoaded: () => true,
  getHostRuntimeStore: () => ({
    acquireDirectoryDemand: runtime.demands,
    subscribeAll: () => () => {},
  }),
  useHostRuntimeIsConnected: () =>
    useSyncExternalStore(
      (fn) => {
        runtime.listeners.add(fn);
        return () => runtime.listeners.delete(fn);
      },
      () => runtime.connected,
    ),
}));
vi.mock("@/runtime/host-features", () => ({
  useHostFeature: (_host: string, feature: string) =>
    feature === "projectLeadLinks" || feature === "projectLeadHierarchy",
}));
vi.mock("./maintenance-lead-row", () => ({ MaintenanceLeadRow: () => null }));
vi.mock("./use-remote-roster", () => ({ useRemoteRoster: runtime.roster }));
vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ error: vi.fn(), show: runtime.showToast }),
}));
vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: runtime.navigate }));
vi.mock("react-i18next", async (original) => ({
  ...(await original<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string, vars?: { count?: number; lead?: string }) => {
      if (key === "projectLeads.pendingApprovals") return `승인 대기 ${vars?.count}건`;
      if (key === "projectLeads.linkedApprovalNotice")
        return `연결된 리드 · 승인 대기 ${vars?.count}건`;
      if (key === "projectLeads.runningTeams") return `작업 중 ${vars?.count}팀`;
      if (key === "projectLeads.title") return "관리 리드";
      if (key === "projectLeads.unlink") return `연결 해제 ${vars?.lead}`;
      return key;
    },
  }),
}));

const host = "synthetic-editor-host";
function member(id: string, parent?: string): Agent {
  return {
    ...agentFixture,
    requiresAttention: false,
    attentionReason: null,
    status: "idle",
    serverId: host,
    id,
    title: id,
    workspaceId: "docs",
    labels: parent
      ? { "paseo.parent-agent-id": parent, "paseo.parent-server-id": host }
      : { "paseo.role": "assistant" },
  };
}
function request(id: string, agentId: string): PendingPermission {
  return {
    key: id,
    agentId,
    request: {
      id,
      kind: "tool",
      name: "preview_document",
      provider: "codex",
      title: "Private synthetic title",
    },
  };
}
function connect(connected: boolean) {
  runtime.connected = connected;
  for (const subscriber of runtime.listeners) subscriber();
}

afterEach(() => {
  cleanup();
  useSessionStore.getState().clearSession(host);
  runtime.connected = true;
  runtime.roster.mockReturnValue([]);
  runtime.listeners.clear();
  runtime.navigate.mockClear();
  runtime.demands.mockClear();
  runtime.showToast.mockClear();
  runtime.dismissToast.mockClear();
});

it("shows the local linked team's count in the real Lead picker without forwarding any approval card", async () => {
  vi.stubGlobal("React", React);
  await page.viewport(1060, 760);
  const supervisor = {
    ...member("문서 총괄"),
    metadata: { [PROJECT_LEAD_LINKS_KEY]: ["편집 리드", "검토 리드"] },
  };
  const agents = [
    supervisor,
    member("편집 리드"),
    member("검토 리드"),
    member("편집 작업자", "편집 리드"),
    { ...member("요약 작업자", "편집 작업자"), status: "running" as const },
    member("다른 리드"),
  ];
  const store = useSessionStore.getState();
  store.initializeSession(host, null);
  store.setAgents(host, new Map(agents.map((agent) => [agent.id, agent])));
  const setRequests = (...entries: PendingPermission[]) =>
    store.setPendingPermissions(host, new Map(entries.map((entry) => [entry.key, entry])));
  const unrelated = request("unrelated", "다른 리드");
  setRequests(unrelated);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CoreRegistriesProvider>
        <ProjectLeadsTrack serverId={host} agentId={supervisor.id} />
      </CoreRegistriesProvider>
    </QueryClientProvider>,
  );
  const toggle = screen.getByTestId("project-leads-track");
  expect(toggle.getAttribute("aria-label")).toContain("작업 중 1팀");
  expect(toggle.getAttribute("aria-label")).not.toContain("승인 대기");
  expect(runtime.showToast).not.toHaveBeenCalled();
  const first = request("edit", "편집 작업자");
  const next = request("summary", "요약 작업자");
  await act(async () => setRequests(unrelated, first, next));
  await waitFor(() => expect(toggle.getAttribute("aria-label")).toContain("승인 대기 2건"));
  expect(runtime.showToast).toHaveBeenCalledExactlyOnceWith(
    "연결된 리드 · 승인 대기 2건",
    expect.objectContaining({ variant: "warning", testID: "linked-lead-approval-notice" }),
  );
  await act(async () => setRequests(unrelated, first, next));
  expect(runtime.showToast).toHaveBeenCalledTimes(1);
  await userEvent.click(toggle);
  const editRow = screen.getByTestId("linked-project-lead:편집 리드");
  const reviewRow = screen.getByTestId("linked-project-lead:검토 리드");
  expect(within(editRow).getByTestId("linked-lead-running")).toBeTruthy();
  expect(within(reviewRow).queryByTestId("linked-lead-running")).toBeNull();
  await act(async () =>
    store.setAgents(
      host,
      new Map(agents.map((agent) => [agent.id, { ...agent, status: "idle" as const }])),
    ),
  );
  await waitFor(() => expect(toggle.getAttribute("aria-label")).not.toContain("작업 중"));
  expect(within(editRow).queryByTestId("linked-lead-running")).toBeNull();
  expect(within(editRow).getByText("승인 대기 2건")).toBeTruthy();
  expect(within(reviewRow).queryByText(/승인 대기/)).toBeNull();
  expect(screen.queryByText("Private synthetic title")).toBeNull();
  expect(screen.queryByRole("button", { name: /^(허용|승인|거절|Allow|Deny)$/ })).toBeNull();
  expect(runtime.navigate).not.toHaveBeenCalled();
  expect(runtime.demands).not.toHaveBeenCalled();
  await act(async () => setRequests(unrelated, next));
  await waitFor(() => expect(within(editRow).getByText("승인 대기 1건")).toBeTruthy());
  await act(async () => connect(false));
  expect(screen.queryByTestId("linked-lead-approval-status")).toBeNull();
  expect(runtime.dismissToast).toHaveBeenCalled();
  await act(async () => connect(true));
  expect(within(editRow).getByText("승인 대기 1건")).toBeTruthy();
  await act(async () => {
    store.setAgents(
      host,
      new Map(
        agents.map((agent) => [
          agent.id,
          agent.id === supervisor.id
            ? { ...supervisor, metadata: { [PROJECT_LEAD_LINKS_KEY]: ["검토 리드"] } }
            : agent,
        ]),
      ),
    );
  });
  expect(screen.queryByTestId("linked-project-lead:편집 리드")).toBeNull();
  expect(toggle.getAttribute("aria-label")).not.toContain("승인 대기");
});

it("opens the common Lead panel on a promoted session and lists only its promoted reports", async () => {
  vi.stubGlobal("React", React);
  const parent = member("총괄");
  const promoted = (id: string, parentId: string): Agent => ({
    ...member(id, parentId),
    metadata: { "paseo.coordination-role": "lead" },
  });
  const manager = promoted("승격 리드", parent.id);
  const child = promoted("승격 리드의 하위 리드", manager.id);
  const unrelated = promoted("다른 하위 리드", parent.id);
  const worker = member("일반 서브", manager.id);
  const agents = [parent, manager, child, unrelated, worker];
  const store = useSessionStore.getState();
  store.initializeSession(host, null);
  store.setAgents(host, new Map(agents.map((agent) => [agent.id, agent])));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CoreRegistriesProvider>
        <ProjectLeadsTrack serverId={host} agentId={manager.id} />
      </CoreRegistriesProvider>
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByTestId("project-leads-track"));
  expect(screen.getByText(/총괄/)).toBeTruthy();
  await userEvent.click(screen.getByTestId(`coordinated-project-lead:${child.id}`));
  expect(runtime.navigate).toHaveBeenCalledWith({ serverId: host, agentId: child.id });
  expect(screen.queryByTestId(`coordinated-project-lead:${unrelated.id}`)).toBeNull();
  expect(screen.queryByTestId(`coordinated-project-lead:${worker.id}`)).toBeNull();
  expect(screen.queryByText("projectLeads.link")).toBeNull();
});

it("tracks an idle remote lead's nested work only on a ready matching host and workspace", () => {
  const store = useSessionStore.getState();
  store.initializeSession(host, null);
  const lead = { ...member("lead"), metadata: { [PROJECT_LEAD_LINKS_KEY]: ["child"] } };
  const child = { ...member("child"), metadata: { [PROJECT_LEAD_LINKS_KEY]: ["lead"] } };
  const worker: Agent = { ...member("worker", "child"), status: "running" };
  const unrelated: Agent = { ...member("other"), status: "running" };
  const link = { serverId: host, agentId: "lead", workspaceId: "docs", title: "Lead" };
  const activity = () =>
    linkedLeadActivity({
      sessions: useSessionStore.getState().sessions,
      serverId: "book",
      agentId: "root",
      localConnected: true,
      localIds: [],
      remoteRoster: [
        { link, state: "ready" },
        { link, state: "offline" },
        { link, state: "checking" },
        { link: { ...link, workspaceId: "moved" }, state: "ready" },
      ],
    });
  const setWorker = (agent: Agent) =>
    store.setAgents(host, new Map([lead, child, agent, unrelated].map((a) => [a.id, a])));
  setWorker(worker);
  expect(activity().remote).toEqual([true, false, false, false]);
  expect(activity().count).toBe(1);
  setWorker({ ...worker, requiresAttention: true, attentionReason: "permission" });
  expect(activity().count).toBe(0);
  setWorker({ ...worker, archivedAt: new Date() });
  expect(activity().count).toBe(0);
  setWorker({ ...worker, status: "idle" });
  expect(activity().count).toBe(0);
});

it("renders a remote team's ring beside the lead and removes it on disconnect", async () => {
  vi.stubGlobal("React", React);
  const store = useSessionStore.getState();
  const book = "synthetic-book";
  const link = { serverId: host, agentId: "mini", workspaceId: "docs", title: "Mac mini" };
  const lead = member("mini");
  const worker: Agent = { ...member("helper", "mini"), status: "running" };
  const coordinator = { ...member("root"), serverId: book };
  store.initializeSession(host, null);
  store.initializeSession(book, null);
  try {
    store.setAgents(book, new Map([[coordinator.id, coordinator]]));
    store.setAgents(
      host,
      new Map([
        [lead.id, lead],
        [worker.id, worker],
      ]),
    );
    runtime.roster.mockReturnValue([{ link, state: "ready", title: link.title }]);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CoreRegistriesProvider>
          <ProjectLeadsTrack serverId={book} agentId={coordinator.id} />
        </CoreRegistriesProvider>
      </QueryClientProvider>,
    );
    const toggle = screen.getByTestId("project-leads-track");
    expect(toggle.getAttribute("aria-label")).toContain("작업 중 1팀");
    await userEvent.click(toggle);
    expect(screen.getByTestId("linked-lead-running")).toBeTruthy();
    runtime.roster.mockReturnValue([{ link, state: "offline", title: link.title }]);
    await act(async () => connect(false));
    await waitFor(() => expect(screen.queryByTestId("linked-lead-running")).toBeNull());
    expect(toggle.getAttribute("aria-label")).not.toContain("작업 중");
  } finally {
    cleanup();
    store.clearSession(book);
  }
});
