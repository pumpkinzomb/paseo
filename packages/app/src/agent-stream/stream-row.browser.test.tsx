import { PaneFocusProvider, createPaneFocusContextValue } from "@/panels/pane-context";
import { ToastProvider } from "@/contexts/toast-context";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AgentStreamMessageSchema } from "@getpaseo/protocol/messages";
import { useSessionStore } from "@/stores/session-store";
import { createTimelineReplica, createViewedTimelineOwner } from "@/timeline/viewed-timeline-sync";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { AgentStreamView as StreamView } from "./view";
import { page } from "vitest/browser";
import React, { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyStreamEvent, type StreamItem } from "@/types/stream";
import type { StreamLayoutItem } from "./layout";
import type { StreamViewportHandle } from "./strategy";
import { renderStreamRow } from "./stream-row";

const pluginProbe = vi.hoisted(() => ({ transform: vi.fn() }));
// Keep the real plugin projection and chat view; inject an enabled transform at its registry hook.
vi.mock("@/plugins/timeline", async (load) => ({
  ...(await load<typeof import("@/plugins/timeline")>()),
  useInstalledTimelineTransform: () => pluginProbe.transform,
}));

const remoteApprovalProbe = vi.hoisted(() => ({ select: vi.fn((): unknown[] => []) }));
vi.mock("@/project-leads/use-linked-remote-approvals", () => ({
  useLinkedRemoteApprovals: remoteApprovalProbe.select,
}));

const wirePaneContext = {
  id: "avatar-wire-agent",
  serverId: "avatar-wire-host",
  cwd: "/workspace",
  status: "idle" as const,
};
const visibleAvatarPaneContext = {
  ...wirePaneContext,
  id: "avatar-visible-agent",
  serverId: "avatar-visible-host",
  status: "running" as const,
};
const wireTurnPresentation = {
  isActive: false,
  isCancelling: false,
  turnId: null,
  startedAt: null,
};
const wireHistoryPagination = {
  hasOlder: false,
  isLoadingOlder: false,
  progressKey: null,
  onLoadOlder: () => false,
};

// stream-row.tsx is compiled with the React Compiler here, as Expo compiles it.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function AgentStreamView(props: React.ComponentProps<typeof StreamView>) {
  const [{ actions, scopes }] = React.useState(() => {
    const actionScopes = createActionScopeStore();
    return { scopes: actionScopes, actions: createActionRegistry({ scopes: actionScopes }) };
  });
  return (
    <ActionRegistryProvider actions={actions} scopes={scopes}>
      <StreamView {...props} />
    </ActionRegistryProvider>
  );
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  remoteApprovalProbe.select.mockReset().mockReturnValue([]);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const turnHost: StreamItem = {
  kind: "user_message",
  id: "host",
  text: "Fix the build",
  timestamp: new Date(0),
};

const turnHostLayout: StreamLayoutItem = {
  item: turnHost,
  aboveItem: null,
  // The turn's rows land below another row, so opening it leaves the host's layout unchanged.
  belowItem: null,
  gapBelow: 0,
  assistantSpacing: "default",
  completedFooter: null,
  toolSequence: "none",
  isFirstInUserGroup: true,
  isLastInUserGroup: true,
  isLastInToolSequence: false,
  frameOrder: "content-then-footer",
  phase: "complete",
};

it("shows a failed linked approval and lets the owner retry that exact request", async () => {
  useSessionStore.getState().initializeSession(wirePaneContext.serverId, null);
  const query = new QueryClient();
  const respond = vi
    .fn()
    .mockRejectedValueOnce(new Error("connection interrupted"))
    .mockResolvedValue(undefined);
  remoteApprovalProbe.select.mockReturnValue([
    {
      lead: {
        serverId: "mini",
        workspaceId: "trader",
        agentId: "trader-lead",
        title: "Trader Lead",
      },
      client: {
        getLastServerInfoMessage: () => ({ hostname: "Mac mini" }),
        respondToPermissionAndWait: respond,
      },
      permissions: [
        {
          key: "remote-request",
          agentId: "trader-lead",
          request: {
            id: "remote-request",
            kind: "tool",
            name: "Install Node 22",
            provider: "codex",
          },
        },
      ],
    },
  ]);
  try {
    host.style.cssText = "display:flex;flex-direction:column;width:600px;height:500px";
    await act(async () => {
      root.render(
        <QueryClientProvider client={query}>
          <ToastProvider>
            <PaneFocusProvider
              value={createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true })}
            >
              <AgentStreamView
                agentId={wirePaneContext.id}
                serverId={wirePaneContext.serverId}
                context={wirePaneContext}
                streamItems={[turnHost]}
                pendingPermissions={new Map()}
                turnPresentation={wireTurnPresentation}
                revealInitialHistory
                historyPagination={wireHistoryPagination}
              />
            </PaneFocusProvider>
          </ToastProvider>
        </QueryClientProvider>,
      );
    });
    expect(host.textContent).toContain("Mac mini · Trader Lead");
    await act(async () => {
      await page.getByTestId("permission-request-accept").click();
    });
    await expect.element(page.getByTestId("permission-response-error")).toBeVisible();
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      "trader-lead",
      "remote-request",
      { behavior: "allow", selectedActionId: "accept" },
      15000,
    );
    await act(async () => {
      await page.getByTestId("permission-request-accept").click();
    });
    await expect.element(page.getByTestId("permission-response-error")).not.toBeInTheDocument();
    expect(respond).toHaveBeenCalledTimes(2);
    expect(respond).toHaveBeenNthCalledWith(
      2,
      "trader-lead",
      "remote-request",
      { behavior: "allow", selectedActionId: "accept" },
      15000,
    );
  } finally {
    query.clear();
    useSessionStore.setState((state) => {
      const { [wirePaneContext.serverId]: _testSession, ...sessions } = state.sessions;
      return { sessions };
    });
  }
});

it("renders a revised row again when its layout is unchanged", () => {
  // The turn's open state lives outside the row, as `getCollapsedTurn` reads it in view.tsx.
  let turnOpen = false;
  const renderStreamItem = () => <span>{turnOpen ? "open" : "closed"}</span>;
  const viewportRef = createRef<StreamViewportHandle>();
  const layoutItemById = new Map([[turnHost.id, turnHostLayout]]);
  const renderRow = (item: StreamItem) =>
    act(() =>
      root.render(renderStreamRow({ item, layoutItemById, renderStreamItem, viewportRef })),
    );

  renderRow(turnHost);
  expect(host.textContent).toBe("closed");

  turnOpen = true;
  // useRevisedHistoryRows hands the row a fresh item when its display state changes.
  renderRow({ ...turnHost });

  expect(host.textContent).toBe("open");
});

it("keeps a contextual avatar reply inside the followed viewport below a tall coding head", async () => {
  const serverId = "avatar-visible-host",
    agentId = "avatar-visible-agent";
  await page.viewport(800, 650);
  useSessionStore.getState().initializeSession(serverId, null);
  const query = new QueryClient();
  pluginProbe.transform.mockReset();
  const paragraph = Array.from(
    { length: 70 },
    (_, index) => `Work paragraph ${index}: comparing the two transport paths.`,
  ).join("\n\n");
  let active = true,
    generation = 0;
  const cursor = (seq: number, anchorSeq = seq) => ({ epoch: "visible-avatar", seq, anchorSeq });
  let state = applyStreamEvent({
    tail: [],
    head: [],
    event: {
      type: "timeline",
      provider: "codex",
      item: { type: "assistant_message", messageId: "coding", text: paragraph },
    },
    timestamp: new Date(1000),
    timelineCursor: cursor(1),
  });
  const activePresentation = {
    ...wireTurnPresentation,
    isActive: true,
    turnId: "coding-turn",
    startedAt: new Date(1000),
  };
  const completedPresentation = { ...activePresentation, isActive: false };
  const renderPane = () => {
    host.style.cssText = "display:flex;flex-direction:column;width:600px;height:500px";
    act(() =>
      root.render(
        <QueryClientProvider client={query}>
          <ToastProvider>
            <PaneFocusProvider
              value={createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true })}
            >
              <AgentStreamView
                key={generation}
                agentId={agentId}
                serverId={serverId}
                context={visibleAvatarPaneContext}
                streamItems={state.tail}
                streamHead={state.head}
                pendingPermissions={new Map()}
                turnPresentation={active ? activePresentation : completedPresentation}
                isInitialHistoryLoading={false}
                revealInitialHistory
                readOnly
                historyPagination={wireHistoryPagination}
              />
            </PaneFocusProvider>
          </ToastProvider>
        </QueryClientProvider>,
      ),
    );
  };
  const settle = async () => {
    await act(async () => {
      for (let frame = 0; frame < 5; frame++)
        await new Promise((resolve) => requestAnimationFrame(resolve));
    });
  };
  try {
    renderPane();
    await settle();
    const scroll = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
    if (!scroll) throw new Error("Expected actual chat scroll container");
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight * 2);
    state = applyStreamEvent({
      ...state,
      event: {
        type: "timeline",
        provider: "codex",
        item: {
          type: "assistant_message",
          source: "avatar_reaction",
          messageId: "touch-reply",
          text: "I felt that; comparing these positions with you.",
        },
      },
      timestamp: new Date(2000),
      timelineCursor: cursor(2),
    });
    renderPane();
    await settle();
    // DOM navigation keys use the row ID, not the provider's messageId.
    const replyRow = [...state.tail, ...state.head].find(
      (item) => item.kind === "assistant_message" && item.messageId === "touch-reply",
    );
    if (!replyRow) throw new Error("Expected admitted avatar reply in timeline");
    const replySelector = `[data-message-id="${CSS.escape(replyRow.id)}"]`;
    const reply = host.querySelector<HTMLElement>(replySelector);
    if (!reply) throw new Error("Expected admitted avatar reply in actual chat DOM");
    const assertReplyVisible = () => {
      const element = host.querySelector<HTMLElement>(replySelector);
      if (!element) throw new Error("Expected stable avatar reply row");
      const viewport = scroll.getBoundingClientRect(),
        bounds = element.getBoundingClientRect();
      expect(bounds.bottom).toBeGreaterThan(viewport.top);
      expect(bounds.top).toBeLessThan(viewport.bottom);
      expect(host.querySelectorAll(replySelector)).toHaveLength(1);
    };
    assertReplyVisible();
    state = applyStreamEvent({
      ...state,
      event: {
        type: "timeline",
        provider: "codex",
        item: {
          type: "assistant_message",
          messageId: "coding",
          text: "\n\nCoding continuation still belongs to the original work row.",
        },
      },
      timestamp: new Date(3000),
      timelineCursor: cursor(3, 1),
    });
    state = applyStreamEvent({
      ...state,
      event: {
        type: "timeline",
        provider: "codex",
        item: {
          type: "assistant_message",
          source: "avatar_reaction",
          messageId: "touch-reply",
          text: " Still here.",
        },
      },
      timestamp: new Date(2000),
      timelineCursor: cursor(4, 2),
    });
    renderPane();
    await settle();
    assertReplyVisible();
    expect(host.querySelectorAll('[data-message-id="coding"]')).toHaveLength(1);
    expect(state.head.find((item) => item.kind === "assistant_message")?.text).toContain(
      "Coding continuation",
    );
    state = applyStreamEvent({
      ...state,
      event: {
        type: "timeline",
        provider: "codex",
        item: {
          type: "assistant_message",
          source: "avatar_reaction",
          messageId: "touch-reply",
          text: "I felt that; comparing these positions with you. Still here.",
        },
      },
      timestamp: new Date(2000),
      source: "canonical",
      timelineCursor: cursor(4, 2),
    });
    renderPane();
    await settle();
    assertReplyVisible();
    // A deliberate upward scroll owns the viewport; a reaction must not steal it back.
    act(() => {
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -800, bubbles: true }));
      scroll.scrollTop = 0;
      scroll.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    state = applyStreamEvent({
      ...state,
      event: {
        type: "timeline",
        provider: "codex",
        item: {
          type: "assistant_message",
          source: "avatar_reaction",
          messageId: "touch-reply",
          text: " Checking carefully.",
        },
      },
      timestamp: new Date(2000),
      timelineCursor: cursor(5, 2),
    });
    renderPane();
    await settle();
    expect(scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop).toBeGreaterThan(
      scroll.clientHeight,
    );
    act(() => {
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 800, bubbles: true }));
      scroll.scrollTop = scroll.scrollHeight;
      scroll.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    state = applyStreamEvent({
      ...state,
      event: { type: "turn_completed", provider: "codex" },
      timestamp: new Date(6000),
      timelineCursor: cursor(6),
    });
    active = false;
    renderPane();
    await settle();
    assertReplyVisible();
    const cached = JSON.parse(JSON.stringify(state)) as typeof state;
    for (const item of cached.tail) item.timestamp = new Date(String(item.timestamp));
    state = { tail: cached.tail, head: [], changedTail: true, changedHead: true };
    generation++;
    renderPane();
    await settle();
    const replayScroll = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
    const replayReply = host.querySelector<HTMLElement>(replySelector);
    if (!replayScroll || !replayReply) throw new Error("Expected cold restored chat and reply");
    expect(replayReply.getBoundingClientRect().bottom).toBeGreaterThan(
      replayScroll.getBoundingClientRect().top,
    );
    expect(host.querySelectorAll(replySelector)).toHaveLength(1);
  } finally {
    query.clear();
  }
});

it("keeps SDK wire touch audit out of the actual chat pane during live ingestion and history", async () => {
  const serverId = "avatar-wire-host",
    agentId = "avatar-wire-agent";
  await page.viewport(800, 650);
  useSessionStore.getState().initializeSession(serverId, null);
  const query = new QueryClient();
  const makeOwner = () => {
    const replica = createTimelineReplica({
      serverId,
      storage: { readTimeline: async () => undefined, commitTimeline: () => {} },
      prepareAgent: async () => {},
    });
    return createViewedTimelineOwner({
      serverId,
      replica,
      replaceDemandedAgentIds: () => {},
      applyTurnLiveness: () => {},
      ports: {
        canCheckFreshness: () => false,
        observe: () => ({ ready: Promise.resolve(), release: async () => {} }),
        readCursor: () => undefined,
        fetchPage: async () => ({ hasNewer: false, endCursor: null, outcome: "applied" }),
        fetchLatestTail: async () => {},
        reportError: () => {},
      },
    });
  };
  let owner = makeOwner();
  const text = "[Avatar touch: cheek_poke, right_cheek, count 1, 108 ms]";
  const audit = {
    eventId: "00000000-0000-4000-8000-000000000001",
    receivedAt: 1000,
    gesture: { kind: "cheek_poke", region: "right_cheek", count: 1, durationMs: 108 },
  };
  const wire = AgentStreamMessageSchema.parse(
    JSON.parse(
      JSON.stringify({
        type: "agent_stream",
        payload: {
          agentId,
          epoch: "touch-epoch",
          seq: 1,
          timestamp: new Date(1000).toISOString(),
          event: {
            type: "timeline",
            provider: "codex",
            item: {
              type: "user_message",
              text,
              messageId: "provider-echo",
              clientMessageId: audit.eventId,
              source: "avatar_gesture",
              avatarGesture: audit,
            },
          },
        },
      }),
    ),
  );
  const history = {
    requestId: "history",
    agentId,
    agent: null,
    direction: "tail" as const,
    projection: "canonical" as const,
    epoch: "touch-epoch",
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
    startCursor: null,
    endCursor: null,
    hasOlder: false,
    hasNewer: false,
    entries: [],
    error: null,
  };
  pluginProbe.transform.mockImplementation(({ item, sourceId }) =>
    item.type === "user_message" && item.avatarGesture
      ? [
          {
            type: "plugin",
            pluginId: "touch-probe",
            id: sourceId,
            kind: "probe",
            version: 1,
            data: { text: "transformed touch must stay hidden" },
          },
        ]
      : undefined,
  );
  try {
    owner.applyTimelineResponse(history);
    const { event, timestamp, ...position } = wire.payload;
    owner.applyStreamEvent(agentId, {
      event,
      timestamp: new Date(timestamp),
      seq: position.seq,
      epoch: position.epoch,
    });
    owner.flushStreamAgent(agentId);
    // Same text is also a real ordinary human message. It must remain visible.
    owner.applyStreamEvent(agentId, {
      event: {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text, messageId: "human" },
      },
      timestamp: new Date(2000),
      seq: 2,
      epoch: "touch-epoch",
    });
    owner.flushStreamAgent(agentId);
    expect(
      useSessionStore.getState().sessions[serverId].agentStreamTail.get(agentId)?.[0],
    ).toMatchObject({ avatarGesture: audit, source: "avatar_gesture" });
    const renderPane = () => {
      const session = useSessionStore.getState().sessions[serverId];
      host.style.cssText = "width:600px;height:500px";
      act(() =>
        root.render(
          <QueryClientProvider client={query}>
            <ToastProvider>
              <PaneFocusProvider
                value={createPaneFocusContextValue({
                  isWorkspaceFocused: true,
                  isPaneFocused: true,
                })}
              >
                <AgentStreamView
                  agentId={agentId}
                  serverId={serverId}
                  context={wirePaneContext}
                  streamItems={session.agentStreamTail.get(agentId) ?? []}
                  streamHead={session.agentStreamHead.get(agentId) ?? []}
                  pendingPermissions={new Map()}
                  turnPresentation={wireTurnPresentation}
                  isInitialHistoryLoading={false}
                  revealInitialHistory={true}
                  readOnly
                  historyPagination={wireHistoryPagination}
                />
              </PaneFocusProvider>
            </ToastProvider>
          </QueryClientProvider>,
        ),
      );
    };
    await act(async () => {
      renderPane();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await page.screenshot({ element: host });
    expect(host.textContent?.split(text).length).toBe(2);
    expect(host.textContent).not.toContain("Plugin timeline item unavailable");
    expect(pluginProbe.transform).toHaveBeenCalledWith(
      expect.objectContaining({ item: expect.objectContaining({ avatarGesture: audit }) }),
    );
    // A reload creates a new owner/session, rather than clearing data beneath a live cursor.
    act(() => {
      root.render(null);
      owner.dispose();
      useSessionStore.getState().clearSession(serverId);
      useSessionStore.getState().initializeSession(serverId, null);
    });
    owner = makeOwner();
    act(() =>
      owner.applyTimelineResponse({
        ...history,
        requestId: "history-reload",
        window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
        startCursor: { epoch: "touch-epoch", seq: 1 },
        endCursor: { epoch: "touch-epoch", seq: 2 },
        entries: [
          {
            provider: "codex",
            item:
              wire.payload.event.type === "timeline"
                ? wire.payload.event.item
                : { type: "user_message", text: "" },
            timestamp: new Date(1000).toISOString(),
            seqStart: 1,
            seqEnd: 1,
            sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
            collapsed: [],
          },
          {
            provider: "codex",
            item: { type: "user_message", text, messageId: "human" },
            timestamp: new Date(2000).toISOString(),
            seqStart: 2,
            seqEnd: 2,
            sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }],
            collapsed: [],
          },
        ],
      }),
    );
    await act(async () => {
      renderPane();
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(host.textContent?.split(text).length).toBe(2);
    expect(host.textContent).not.toContain("Plugin timeline item unavailable");
    expect(pluginProbe.transform).toHaveBeenCalledWith(
      expect.objectContaining({ item: expect.objectContaining({ avatarGesture: audit }) }),
    );
    expect(
      useSessionStore.getState().sessions[serverId].agentStreamTail.get(agentId)?.[0],
    ).toMatchObject({ avatarGesture: audit });
  } finally {
    act(() => {
      owner.dispose();
      useSessionStore.getState().clearSession(serverId);
    });
    query.clear();
    pluginProbe.transform.mockReset();
  }
}, 30000);

it("shows a Lead reaction inside exactly one user bubble without an assistant reply", async () => {
  const serverId = "reaction-host",
    agentId = "reaction-agent";
  useSessionStore.getState().initializeSession(serverId, null);
  const query = new QueryClient();
  pluginProbe.transform.mockReset();
  let state = { tail: [] as StreamItem[], head: [] as StreamItem[] };
  for (const [index, messageId] of ["first", "second"].entries()) {
    const event = AgentStreamMessageSchema.parse({
      type: "agent_stream",
      payload: {
        agentId,
        epoch: "reaction-epoch",
        seq: index + 1,
        timestamp: new Date(index + 1000).toISOString(),
        event: {
          type: "timeline",
          provider: "codex",
          item: {
            type: "user_message",
            text: "계속 진행해",
            messageId,
            ...(index === 1 ? { leadReaction: "👍" } : {}),
          },
        },
      },
    });
    state = applyStreamEvent({
      ...state,
      event: event.payload.event,
      timestamp: new Date(event.payload.timestamp),
      timelineCursor: { epoch: "reaction-epoch", seq: index + 1, anchorSeq: index + 1 },
    });
  }
  host.style.cssText = "display:flex;flex-direction:column;width:600px;height:400px";
  const reactionContext = buildReactionPaneContext(agentId, serverId);
  try {
    act(() =>
      root.render(
        <QueryClientProvider client={query}>
          <ToastProvider>
            <PaneFocusProvider
              value={createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true })}
            >
              <AgentStreamView
                agentId={agentId}
                serverId={serverId}
                context={reactionContext}
                streamItems={state.tail}
                streamHead={state.head}
                pendingPermissions={new Map()}
                turnPresentation={wireTurnPresentation}
                isInitialHistoryLoading={false}
                revealInitialHistory
                readOnly
                historyPagination={wireHistoryPagination}
              />
            </PaneFocusProvider>
          </ToastProvider>
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => {
      const messages = host.querySelectorAll('[data-testid="user-message"]');
      expect(messages).toHaveLength(2);
      expect(messages[0].textContent).not.toContain("👍");
      expect(messages[1].querySelector('[data-testid="lead-message-reaction"]')?.textContent).toBe(
        "👍",
      );
      expect(host.querySelector('[data-testid="assistant-message"]')).toBeNull();
    });
  } finally {
    query.clear();
    useSessionStore.getState().clearSession(serverId);
  }
});

it.each(["completed", "failed"] as const)(
  "keeps replies visible around a %s internal send",
  async (status) => {
    useSessionStore.getState().initializeSession(wirePaneContext.serverId, null);
    pluginProbe.transform.mockReset();
    const query = new QueryClient();
    const timestamp = new Date();
    const actionText = "Only the other agent should receive this text.";
    const items: StreamItem[] = [
      { ...turnHost, timestamp },
      {
        kind: "assistant_message",
        id: "answer-before-tool",
        text: "Here is what I found and why it matters.",
        timestamp,
      },
      {
        kind: "tool_call",
        id: "send-to-agent",
        timestamp,
        payload: {
          source: "agent",
          data: {
            provider: "claude",
            callId: "send-to-agent",
            name: "mcp__paseo__send_agent_prompt",
            status,
            error: null,
            detail: { type: "unknown", input: { prompt: actionText }, output: null },
          },
        },
      },
      {
        kind: "assistant_message",
        id: "answer-after-tool",
        text: "I sent it to the other agent.",
        timestamp,
      },
    ];
    host.style.cssText = "display:flex;flex-direction:column;width:600px;height:500px";
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={query}>
            <ToastProvider>
              <PaneFocusProvider
                value={createPaneFocusContextValue({
                  isWorkspaceFocused: true,
                  isPaneFocused: true,
                })}
              >
                <AgentStreamView
                  agentId={wirePaneContext.id}
                  serverId={wirePaneContext.serverId}
                  context={wirePaneContext}
                  streamItems={items}
                  streamHead={[]}
                  pendingPermissions={new Map()}
                  turnPresentation={wireTurnPresentation}
                  isInitialHistoryLoading={false}
                  revealInitialHistory
                  readOnly
                  historyPagination={wireHistoryPagination}
                />
              </PaneFocusProvider>
            </ToastProvider>
          </QueryClientProvider>,
        );
      });
      const summary = page.getByTestId("turn-summary");
      const before = page.getByText("Here is what I found and why it matters.", { exact: true });
      const after = page.getByText("I sent it to the other agent.", { exact: true });
      const action = page.getByText(actionText, { exact: true });
      if (status === "completed") {
        await expect.element(before).toBeVisible();
        await expect.element(after).toBeVisible();
        await expect.element(summary).not.toBeInTheDocument();
        await expect.element(action).not.toBeInTheDocument();
        return;
      }
      await expect.element(summary).toBeVisible();
      await expect.element(before).toBeVisible();
      await expect.element(after).toBeVisible();
      await expect.element(action).not.toBeInTheDocument();
      await act(() => summary.click());
      await expect.element(action).toBeVisible();
      await expect.element(before).toBeVisible();
      await expect.element(after).toBeVisible();
      await act(() => summary.click());
      await expect.element(action).not.toBeInTheDocument();
      await expect.element(before).toBeVisible();
      await expect.element(after).toBeVisible();
    } finally {
      query.clear();
      useSessionStore.getState().clearSession(wirePaneContext.serverId);
    }
  },
);

function buildReactionPaneContext(agentId: string, serverId: string) {
  return { ...wirePaneContext, id: agentId, serverId };
}
