import { i18n } from "@/i18n/i18next";
import { expect, describe, it, vi, afterEach, beforeEach } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { act, type ReactNode } from "react";
import { StoredSessionHistory } from "@/app/h/[serverId]/history/[agentId]";
import { selectAgentTimelineState, useSessionStore } from "@/stores/session-store";
import { workspace as baseWorkspace } from "@/plugins/client-state/fixtures";

const actions = vi.hoisted(() => ({
  fetchTimeline: vi.fn(),
  prepareTimeline: vi.fn(),
  refreshAgent: vi.fn(),
}));
const runtime = {
  connectionStatus: "online",
  client: { fetchAgentTimeline: actions.fetchTimeline },
};
vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeSnapshot: () => runtime,
  getHostRuntimeStore: () => ({
    prepareAgentTimeline: actions.prepareTimeline,
    refreshAgent: actions.refreshAgent,
  }),
}));
vi.mock("expo-router", () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useLocalSearchParams: () => ({}),
}));
vi.mock("@/hooks/use-directory-demand", () => ({ useDirectoryDemand: () => {} }));
vi.mock("@/components/host-route-bootstrap-boundary", () => ({
  HostRouteBootstrapBoundary: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/headers/menu-header", () => ({
  MenuHeader: ({ rightContent }: { rightContent: ReactNode }) => <header>{rightContent}</header>,
}));
afterEach(cleanup);

describe("completed task stored history", () => {
  const serverId = "archived-fixture-host";
  const agentId = "retired";
  const workspaceId = "retired-task";
  const parentWorkspaceId = "retired-parent";
  const transcript = {
    agentId,
    direction: "tail",
    projection: "projected",
    epoch: "fixture",
    reset: false,
    window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
    startCursor: { seq: 1 },
    endCursor: { seq: 1 },
    entries: [{
      seqStart: 1,
      seqEnd: 1,
      provider: "codex",
      timestamp: "2026-11-14T00:00:00Z",
      item: { type: "assistant_message", text: "Reviewed and completed" },
    }],
    error: null,
    hasOlder: false,
    hasNewer: false,
  };

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    const state = useSessionStore.getState();
    state.initializeSession(serverId, null);
    state.setWorkspaces(serverId, new Map([[parentWorkspaceId, {
      ...baseWorkspace,
      id: parentWorkspaceId,
      archivedSubSessions: [{
        workspaceId,
        agentId,
        name: "Fixture archived task",
        archivedAt: "2026-11-14T00:00:00Z",
      }],
    }]]));
    state.setHasHydratedWorkspaces(serverId, true);
    actions.prepareTimeline.mockClear();
    actions.refreshAgent.mockClear();
    actions.fetchTimeline.mockReset().mockResolvedValue(transcript);
  });

  const draw = (requestedAgentId = agentId) =>
    render(<StoredSessionHistory {...{ serverId, agentId: requestedAgentId, workspaceId, parentWorkspaceId }} />);

  it("reads exact archived history without refreshing the runtime or mounting a composer", async () => {
    const liveBefore = selectAgentTimelineState(useSessionStore.getState().sessions[serverId], agentId);
    const view = draw();
    await waitFor(() => expect(view.container.textContent).toContain("Reviewed and completed"));
    expect(actions.fetchTimeline).toHaveBeenCalledExactlyOnceWith(agentId, expect.objectContaining({
      direction: "tail", timeout: 10_000, storedOnly: true,
    }));
    expect(actions.prepareTimeline).not.toHaveBeenCalled();
    expect(actions.refreshAgent).not.toHaveBeenCalled();
    expect(view.container.querySelector("textarea, input, [contenteditable=true]")).toBeNull();
    expect(selectAgentTimelineState(useSessionStore.getState().sessions[serverId], agentId)).toEqual(liveBefore);
  });

  it("shows a stored-only read error and retries the same transcript", async () => {
    actions.fetchTimeline.mockRejectedValueOnce(new Error("history read failed"));
    const view = draw();
    await waitFor(() => expect(view.container.textContent).toContain("history read failed"));
    act(() => view.getByRole("button", { name: "Retry" }).click());
    await waitFor(() => expect(view.container.textContent).toContain("Reviewed and completed"));
    expect(actions.fetchTimeline).toHaveBeenCalledTimes(2);
    expect(actions.refreshAgent).not.toHaveBeenCalled();
  });

  it("does not fetch another agent through the archived task route", () => {
    draw("unrelated-active-agent");
    expect(actions.fetchTimeline).not.toHaveBeenCalled();
    expect(actions.refreshAgent).not.toHaveBeenCalled();
  });
});

