import { userEvent } from "vitest/browser";
import { noteReply, useCoordinatorInbox } from "@/default-assistant/coordinator-unread";
import React, { type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CoordinatorRail } from "./coordinator-rail";
import { matchNews } from "./coordinator-news";
import { News } from "./coordinator-news-view";
import { agendaPrefs, agendaChanged } from "./coordinator-agenda";
import { parseTime, preserveTime } from "./coordinator-event-editor";
import { CoordinatorReminders } from "./coordinator-reminders";
import { SidebarCoordinator } from "./sidebar-coordinator";

const state = vi.hoisted(() => ({
  sessions: {} as Record<string, unknown>,
  offline: new Set<string>(),
  listHosts: vi.fn(),
  setReciprocalHost: vi.fn(),
  getLastServerInfoMessage: vi.fn(),
  demand: vi.fn(() => vi.fn()),
  hosts: [{ serverId: "home", label: "Mac" }],
  storage: new Map<string, string>(),
  notify: vi.fn(),
  fetchAgentTimeline: vi.fn(),
  saved: null as string | null,
  connected: true,
  platform: "win32",
  google: vi.fn(),
  mac: vi.fn(),
  open: vi.fn(),
  updateAgent: vi.fn(),
  invokePluginRpc: vi.fn(),
  scheduleList: vi.fn(async () => ({
    schedules: [{ id: "p1", status: "paused", name: "P1", health: "repeated_slot" }],
  })),
  manageOwnerMemory: vi.fn(),
  manageExternalAgents: vi.fn(),
  getDefaultAssistantConversation: vi.fn(),
  onNavigate: vi.fn(),
}));
vi.mock("@/desktop/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/desktop/host")>()),
  getDesktopHost: () => ({
    platform: state.platform,
    notification: { sendNotification: state.notify },
    googleCalendar: state.google,
    calendarBrief: state.mac,
  }),
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) =>
      key.startsWith("neko.sidebar.") ? state.saved : (state.storage.get(key) ?? null),
    setItem: async (_: string, value: string) => {
      if (_.startsWith("neko.sidebar.")) state.saved = value;
      else state.storage.set(_, value);
    },
  },
}));
vi.mock("@/hooks/use-is-local-daemon", () => ({ useLocalDaemonServerId: () => "home" }));
vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => state.hosts,
  useHostRuntimeClient: () => state,
  getHostRuntimeStore: () => ({ getClient: () => state, acquireDirectoryDemand: state.demand }),
  useHostRuntimeIsConnected: (id: string) => state.connected && !state.offline.has(id),
  useHostRuntimeConnectionStatuses: (ids: string[]) =>
    new Map(
      ids.map((id) => [id, state.connected && !state.offline.has(id) ? "online" : "offline"]),
    ),
}));
vi.mock("@/stores/session-store", () => ({
  selectAgentTurnPresentation: vi.fn(),
  useSessionStore: Object.assign(
    (select: (input: unknown) => unknown) => select({ sessions: state.sessions }),
    { getState: () => ({ sessions: state.sessions, agentLastActivity: new Map() }) },
  ),
}));
vi.mock("@/default-assistant/conversation", () => ({ cacheAssistantConversation: vi.fn() }));
vi.mock("@/default-assistant/conversation-navigation", () => ({
  navigateAssistantConversation: state.open,
}));
vi.mock("@/project-leads/use-remote-roster", () => ({ useRemoteRoster: () => [] }));
vi.mock("./sidebar-lead-identity", () => ({ HostIdentity: () => <div>memory</div> }));
vi.mock("@/components/adaptive-modal-sheet", () => ({
  FULL_SHEET_SNAP_POINTS: ["100%"],
  AdaptiveModalSheet: ({
    children,
    header,
  }: {
    children: ReactNode;
    header?: { back?: { onPress: () => void } };
  }) => (
    <section>
      {header?.back && (
        <button type="button" onClick={header.back.onPress}>
          back
        </button>
      )}
      {children}
    </section>
  ),
}));
vi.mock("@/components/ui/form-field", () => ({
  Field: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  FormTextInput: ({
    initialValue,
    onChangeText,
  }: {
    initialValue: string;
    onChangeText: (v: string) => void;
  }) => {
    const change = React.useCallback(
      (e: React.ChangeEvent<HTMLInputElement>) => onChangeText(e.target.value),
      [onChangeText],
    );
    return <input defaultValue={initialValue} onChange={change} />;
  },
}));
vi.mock("@/utils/open-external-url", () => ({ openExternalUrl: vi.fn() }));
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: vi.fn() }));
vi.mock("@/components/ui/density-icon", () => ({
  DensityIcon: () => <span data-testid="sidebar-icon" />,
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onPress,
    disabled,
  }: {
    children: ReactNode;
    onPress: () => void;
    disabled: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("@/components/rename-modal", () => ({
  AdaptiveRenameModal: ({
    onSubmit,
    onClose,
  }: {
    onSubmit: (name: string) => Promise<void>;
    onClose: () => void;
  }) => {
    const submit = React.useCallback(async () => {
      await onSubmit("  Nova  ");
      onClose();
    }, [onSubmit, onClose]);
    return (
      <button type="button" onClick={submit}>
        name
      </button>
    );
  },
}));
vi.mock("@/default-assistant/lead-creation-sheet", () => ({
  LeadCreationSheet: ({
    target,
    onClose,
    onProvisioned,
  }: {
    target: unknown;
    onClose: () => void;
    onProvisioned: (id: string) => Promise<void>;
  }) => {
    const submit = React.useCallback(async () => {
      expect(target).toEqual({ serverId: "home", hostLabel: "Mac" });
      await onProvisioned("first");
      onClose();
    }, [target, onProvisioned, onClose]);
    return (
      <button type="button" onClick={submit}>
        confirm
      </button>
    );
  },
}));
vi.mock("react-i18next", async (original) => ({
  ...(await original<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (k: string) => k }),
}));
const pin = JSON.stringify({ serverId: "home", agentId: "first", name: "Nova" });
function mount(onAddHost: () => void = vi.fn()) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <SidebarCoordinator onNavigate={state.onNavigate} onAddHost={onAddHost} />
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  state.platform = "win32";
  vi.stubGlobal("React", React);
  state.storage.clear();
  state.fetchAgentTimeline.mockImplementation(async (agentId: string) => ({
    agentId,
    entries: [],
  }));
  state.sessions = { home: { agents: new Map(), serverInfo: { features: { ownerMemory: true } } } };
  state.manageOwnerMemory.mockResolvedValue({});
  state.offline.clear();
  state.hosts = [{ serverId: "home", label: "Mac" }];
  state.connected = true;
  state.saved = pin;
  state.getDefaultAssistantConversation.mockResolvedValue({
    conversation: {
      logicalId: "room",
      activeAgentId: "second",
      segments: [{ agentId: "first" }, { agentId: "second" }],
    },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("puts the coordinator icon after the name inside one button and keeps the brief and settings separate", async () => {
  state.scheduleList.mockResolvedValueOnce({ schedules: [] });
  mount();
  await screen.findByText("Nova");
  const icon = '[data-testid="sidebar-icon"]';
  const button = screen.getByTestId("sidebar-coordinator");
  expect(button.querySelectorAll(icon)).toHaveLength(1);
  expect(
    screen.getByText("Nova").compareDocumentPosition(button.querySelector(icon)!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(screen.getByTestId("coordinator-brief-button").querySelector(icon)).not.toBeNull();
  expect(screen.getByTestId("coordinator-settings").querySelector(icon)).not.toBeNull();
});

it("names a new personal lead and reopens the same conversation after restart and provider handoff", async () => {
  state.saved = null;
  const view = mount();
  const row = screen.getByTestId("sidebar-coordinator") as HTMLButtonElement;
  await waitFor(() => expect(row.disabled).toBe(false));
  fireEvent.click(row);
  fireEvent.click(screen.getByText("defaultAssistant.createLead"));
  fireEvent.click(screen.getByText("name"));
  expect(state.saved).toBeNull();
  fireEvent.click(await screen.findByText("confirm"));
  await screen.findByText("Nova");
  expect(state.updateAgent).toHaveBeenCalledWith("first", {
    name: "Nova",
    labels: { "neko.coordinator": "true" },
  });
  view.unmount();
  mount();
  fireEvent.click(await screen.findByText("Nova"));
  await waitFor(() => expect(state.open).toHaveBeenCalledOnce());
  expect(state.getDefaultAssistantConversation).toHaveBeenCalledWith({ agentId: "first" });
  expect(state.open).toHaveBeenCalledWith(
    expect.objectContaining({
      serverId: "home",
      conversation: expect.objectContaining({ activeAgentId: "second" }),
    }),
  );
});
it.each([true, false])(
  "prefers a connected local host and still loads the remote directory (local online %s)",
  async (online) => {
    state.saved = null;
    state.hosts.unshift({ serverId: "remote", label: "Mini" });
    if (!online) state.offline.add("home");
    const view = mount();
    const row = screen.getByTestId("sidebar-coordinator") as HTMLButtonElement;
    await waitFor(() => expect(row.disabled).toBe(false));
    fireEvent.click(row);
    const names = await screen.findAllByText(/^(Mac|Mini)$/);
    expect(names.map((el) => el.textContent)).toEqual(online ? ["Mac", "Mini"] : ["Mini", "Mac"]);
    expect(state.demand).toHaveBeenCalledWith("remote");
    expect(state.saved).toBeNull();
    view.unmount();
  },
);
it("opens an existing personal conversation on a connected remote host", async () => {
  state.saved = null;
  state.hosts.push({ serverId: "remote", label: "Mini" });
  state.sessions.remote = {
    agents: new Map([
      [
        "first",
        {
          id: "first",
          workspaceId: "w1",
          title: "Remote Sunny",
          labels: { "paseo.role": "assistant" },
          cwd: "/private/assistant/" + "a".repeat(24),
        },
      ],
    ]),
  };
  mount();
  const row = screen.getByTestId("sidebar-coordinator") as HTMLButtonElement;
  await waitFor(() => expect(row.disabled).toBe(false));
  fireEvent.click(row);
  fireEvent.click(await screen.findByText("defaultAssistant.existingLead"));
  fireEvent.click(await screen.findByText(/Remote Sunny/));
  await waitFor(() =>
    expect(state.open).toHaveBeenCalledWith(expect.objectContaining({ serverId: "remote" })),
  );
  expect(JSON.parse(state.saved ?? "null")).toMatchObject({ serverId: "remote", agentId: "first" });
});
it("marks only the pinned conversation host without changing it when another host connects", async () => {
  state.hosts.push({ serverId: "remote", label: "Mini" });
  mount();
  fireEvent.click(await screen.findByTestId("coordinator-settings"));
  const marker = await screen.findByText("agentPanel.unavailable.selectedHost");
  expect(marker.parentElement?.textContent).toContain("Mac");
  expect(screen.getByText("Mini")).toBeTruthy();
  expect(state.saved).toBe(pin);
  expect(state.open).not.toHaveBeenCalled();
});
it("shows the full host on hover without crowding the coordinator name", async () => {
  state.hosts[0].label = "zombcat-home Pro";
  mount();
  await screen.findByText("Nova");
  const button = screen.getByTestId("sidebar-coordinator");
  expect(button.textContent).toBe("Nova");
  await userEvent.hover(button);
  expect(await screen.findByText("zombcat-home Pro")).toBeTruthy();
});
it("keeps the personal lead while its host is offline", async () => {
  state.connected = false;
  mount();
  expect(await screen.findByText("projectLeads.disconnected")).toBeTruthy();
  fireEvent.click(await screen.findByText("Nova"));
  expect(state.saved).toBe(pin);
  expect(state.open).not.toHaveBeenCalled();
  expect(state.getDefaultAssistantConversation).not.toHaveBeenCalled();
});
it("never replaces a saved conversation with a different host response", async () => {
  state.getDefaultAssistantConversation.mockResolvedValue({
    conversation: { activeAgentId: "different", segments: [{ agentId: "different" }] },
  });
  mount();
  fireEvent.click(await screen.findByText("Nova"));
  await screen.findByText("projectLeads.unavailable");
  expect(state.open).not.toHaveBeenCalled();
  expect(state.saved).toBe(pin);
});

it("recovers a failed background read on opening and retries only the failed host", async () => {
  state.hosts.push({ serverId: "mini", label: "Mini" });
  state.sessions.mini = { agents: new Map(), serverInfo: { features: { ownerMemory: true } } };
  const failure = new Error("Open the direct native owner connection to manage memory.");
  state.manageOwnerMemory
    .mockResolvedValueOnce({
      proactive: { enabled: true, current: { id: "one", reason: "blocked", title: "Local task" } },
    })
    .mockRejectedValueOnce(failure)
    .mockRejectedValueOnce(failure)
    .mockResolvedValue({ proactive: { enabled: true, current: null } });
  mount();
  await screen.findByTestId("coordinator-brief-count");
  fireEvent.click(screen.getByTestId("coordinator-brief-button"));
  await screen.findByText(/Mini · defaultAssistant.followUpDirect/);
  expect(screen.getByTestId("brief-suggestion-home")).toBeTruthy();
  expect(state.manageOwnerMemory).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByText("common.actions.retry"));
  await waitFor(() =>
    expect(screen.queryByText(/Mini · defaultAssistant.followUpDirect/)).toBeNull(),
  );
  expect(state.manageOwnerMemory).toHaveBeenCalledTimes(4);
  expect(screen.getByTestId("brief-suggestion-home")).toBeTruthy();
});

it("keeps remote suggestions in the briefing and updates its count after dismissal", async () => {
  state.hosts.push({ serverId: "mini", label: "Mini" });
  state.sessions = { mini: { agents: new Map(), serverInfo: { features: { ownerMemory: true } } } };
  state.scheduleList
    .mockResolvedValueOnce({ schedules: [] })
    .mockResolvedValueOnce({ schedules: [] });
  state.manageOwnerMemory.mockResolvedValueOnce({
    proactive: {
      enabled: true,
      revision: 3,
      current: { id: "remote", title: "Remote task", reason: "blocked" },
    },
  });
  mount();
  await screen.findByTestId("coordinator-brief-count");
  expect(screen.queryByTestId("sidebar-proactive-badge")).toBeNull();
  fireEvent.click(screen.getByTestId("coordinator-brief-button"));
  const row = await screen.findByTestId("brief-suggestion-mini");
  expect(row.textContent).toContain("Mini");
  expect(row.textContent).toContain("Remote task");
  expect(row.textContent).toContain("leadIdentity.proactive.blocked");
  fireEvent.click(screen.getByTestId("brief-dismiss-mini"));
  await waitFor(() => expect(screen.queryByTestId("coordinator-brief-count")).toBeNull());
  expect(state.manageOwnerMemory).toHaveBeenCalledWith({
    kind: "proactive-dismiss",
    id: "remote",
    revision: 3,
  });
  expect(screen.queryByTestId("brief-suggestion-mini")).toBeNull();
  expect(state.open).not.toHaveBeenCalled();
});

it("keeps review paused when proactive suggestions are off and avoids loading history in settings", async () => {
  state.manageOwnerMemory.mockResolvedValue({
    enabled: true,
    proactive: { enabled: false, reviewEnabled: false, revision: 4 },
  });
  mount();
  fireEvent.click(await screen.findByTestId("coordinator-brief-button"));
  fireEvent.click(await screen.findByText("defaultAssistant.briefing.settings"));
  const review = await screen.findByTestId("brief-review");
  fireEvent.click(review);
  expect(state.manageOwnerMemory.mock.calls).toEqual([[{ kind: "proactive-read" }]]);
  expect(state.fetchAgentTimeline).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("brief-proactive"));
  await waitFor(() =>
    expect(state.manageOwnerMemory).toHaveBeenCalledWith({
      kind: "proactive-toggle",
      enabled: true,
      revision: 4,
    }),
  );
});

it("opens the pinned briefing without launching a model turn", async () => {
  state.manageOwnerMemory.mockResolvedValue({
    proactive: {
      enabled: true,
      revision: 7,
      publicEnabled: false,
      current: { id: "due", title: "Check deadline", reason: "blocked" },
    },
  });
  state.invokePluginRpc.mockImplementation(async (_, method) =>
    method === "google.gmail.access"
      ? { grants: [], state: "inactive" }
      : { stage: "agent-not-granted", route: "none", verification: "not-run" },
  );
  state.hosts = [
    { serverId: "home", label: "Mac" },
    { serverId: "mini", label: "Mini" },
  ];
  state.offline.add("mini");
  mount();
  const button = await screen.findByTestId("coordinator-brief-button");
  await waitFor(() => expect(button.textContent).toContain("2"));
  fireEvent.click(button);
  await screen.findByText(/P1 .*defaultAssistant.scheduleIssues.repeated_slot/);
  await screen.findByText(/Mini .*defaultAssistant.scheduleUnknown/);
  expect(state.scheduleList).toHaveBeenCalledTimes(1);
  await screen.findByText("Check deadline");
  expect(state.invokePluginRpc).not.toHaveBeenCalled();
  expect(screen.queryByTestId("brief-proactive")).toBeNull();
  fireEvent.click(await screen.findByText("defaultAssistant.briefing.settings"));
  await screen.findByTestId("brief-proactive");
  expect(screen.queryByText("Check deadline")).toBeNull();
  await waitFor(() => expect(state.invokePluginRpc).toHaveBeenCalledTimes(2));
  fireEvent.click(await screen.findByText("defaultAssistant.rail.connections"));
  await screen.findByText("defaultAssistant.mailAllow");
  fireEvent.click(screen.getByText("back"));
  await screen.findByTestId("brief-proactive");
  fireEvent.click(screen.getByText("back"));
  await screen.findByText("Check deadline");
  expect(state.manageOwnerMemory).toHaveBeenCalledWith({ kind: "proactive-read" });
  expect(state.invokePluginRpc).toHaveBeenCalledWith(
    "external-connections",
    "google.gmail.diagnose",
    { agentId: "second", verify: false },
  );
  expect(state.invokePluginRpc).toHaveBeenCalledTimes(2);
  expect(state.manageOwnerMemory).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("leadIdentity.proactive.enablePublic")).toBeNull();
  expect(state.open).not.toHaveBeenCalled();
});
it("selects two Google accounts on Windows without invoking EventKit or reading unselected events", async () => {
  const accounts = ["Personal", "Studio"];
  const calendars = accounts.map((account, i) => ({
    account,
    id: (i ? "b" : "a").repeat(64),
    name: "Team",
  }));
  state.manageOwnerMemory.mockResolvedValue({ proactive: { enabled: false, revision: 1 } });
  state.google.mockImplementation(async (selection) =>
    selection === "choose"
      ? { status: "ready", accounts, calendars, failed: [] }
      : {
          status: "ready",
          partial: false,
          events: selection.map((calendar: string) => ({
            calendar,
            id: "c".repeat(64),
            title: "Design review",
            start: Date.now() + 60000,
            end: Date.now() + 120000,
            allDay: false,
            day: "2030-01-01",
          })),
        },
  );
  mount();
  fireEvent.click(await screen.findByTestId("coordinator-brief-button"));
  fireEvent.click(await screen.findByText("defaultAssistant.briefing.settings"));
  const reminders = await screen.findByTestId("brief-reminders");
  fireEvent.click(reminders);
  await waitFor(() => expect(reminders.getAttribute("aria-checked")).toBe("false"));
  fireEvent.click(await screen.findByText("defaultAssistant.rail.connections"));
  fireEvent.click(await screen.findByText("defaultAssistant.rail.calendar"));
  const button = await screen.findByText("defaultAssistant.rail.googleCalendar");
  expect(state.google).not.toHaveBeenCalled();
  fireEvent.click(button);
  fireEvent.click(await screen.findByText(/○ Personal/));
  await screen.findByText("Design review");
  expect(state.google).toHaveBeenLastCalledWith([calendars[0]!.id]);
  fireEvent.click(await screen.findByText(/○ Studio/));
  await waitFor(() => expect(state.google).toHaveBeenLastCalledWith(calendars.map((c) => c.id)));
  expect(await screen.findAllByText("Design review")).toHaveLength(1);
  fireEvent.click(screen.getByText("defaultAssistant.clearCalendars"));
  await waitFor(() => expect(screen.queryByText("Design review")).toBeNull());
  expect(state.mac).not.toHaveBeenCalled();
  expect(state.google).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByText("back"));
  expect((await screen.findByTestId("brief-reminders")).getAttribute("aria-checked")).toBe("false");
});

it("opens registered external agents on the pinned host without sending a prompt", async () => {
  state.saved = pin;
  state.manageExternalAgents.mockResolvedValue({
    targets: [{ name: "Studio", id: "a", provider: "codex", address: "thread", sender: "" }],
    messages: [
      { id: "x", target: "a", text: "Build preview", state: "unknown", reply: "", created: 1 },
    ],
  });
  mount();
  fireEvent.click(await screen.findByTestId("coordinator-settings"));
  fireEvent.click(await screen.findByText("defaultAssistant.external.title"));
  expect(await screen.findByText("Studio · Codex")).toBeTruthy();
  expect(await screen.findByText(/defaultAssistant.external.unknown/)).toBeTruthy();
  expect(state.manageExternalAgents.mock.calls).toEqual([[{ kind: "list" }]]);
  expect(state.open).not.toHaveBeenCalled();
});

it("checks a pinned room with the sidebar closed and suppresses duplicate alerts after remount", async () => {
  const calendar = "a".repeat(64);
  const room = JSON.stringify(["neko.agenda.v1", "home", "room"]);
  state.storage.set(
    room,
    JSON.stringify({
      history: false,
      calendars: [],
      google: [calendar],
      done: [],
    }),
  );
  state.notify.mockResolvedValue(true);
  state.google.mockResolvedValue({
    status: "ready",
    partial: false,
    events: [
      {
        id: "c".repeat(64),
        calendar,
        title: "Private",
        allDay: false,
        day: "2030-01-01",
        start: Date.now() + 600000,
        end: Date.now() + 1200000,
      },
    ],
  });
  function background() {
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <CoordinatorReminders />
      </QueryClientProvider>,
    );
  }
  const app = background();
  await waitFor(() => expect(state.notify).toHaveBeenCalledTimes(1));
  expect(state.google).toHaveBeenCalledWith([calendar]);
  expect(state.mac).not.toHaveBeenCalled();
  expect(state.storage.get(room + ".watch")).not.toContain("Private");
  const pending = {
    id: "d".repeat(64),
    calendar,
    title: "New",
    allDay: false,
    day: "2030-01-01",
    start: Date.now() + 120000,
    end: Date.now() + 400000,
  };
  state.google.mockResolvedValue({ status: "ready", partial: false, events: [pending] });
  window.dispatchEvent(new Event(agendaChanged));
  await waitFor(() => expect(state.notify).toHaveBeenCalledTimes(2));
  app.unmount();
  background();
  await waitFor(() => expect(state.getDefaultAssistantConversation).toHaveBeenCalledTimes(2));
  expect(state.notify).toHaveBeenCalledTimes(2);
});

it("explains why discovery is paused and cannot silently enable memory", async () => {
  state.manageOwnerMemory.mockResolvedValue({
    enabled: false,
    proactive: { enabled: true, publicEnabled: false, revision: 2 },
  });
  mount();
  fireEvent.click(await screen.findByTestId("coordinator-brief-button"));
  fireEvent.click(await screen.findByText("defaultAssistant.briefing.settings"));
  await screen.findByText("defaultAssistant.discoveryMemoryOff");
  expect(screen.queryByText("leadIdentity.proactive.enablePublic")).toBeNull();
  expect(state.manageOwnerMemory).toHaveBeenCalledTimes(1);
});

it("selects matching headlines locally without repeating links", () => {
  const first = { url: "a", title: "영상 제작 소식" };
  const second = { url: "b", title: "React release" };
  expect(
    matchNews(
      [first, first, second, { url: "c", title: "Baseball" }],
      ["영상 제작에 관심", "Baseball 관심 없음"],
      "React",
    ),
  ).toEqual([second, first]);
  expect(Number.isNaN(parseTime("2026-02-30 12:00"))).toBe(true);
  const exact = new Date(2026, 2, 30, 12, 30, 41, 500).getTime();
  expect(preserveTime("2026-03-30 12:30", exact)).toBe(exact);
});
it("routes a new event to the chosen calendar and confirms deletion", async () => {
  const calendar = "a".repeat(64),
    version = "b".repeat(64);
  const start = Date.now() + 3600000;
  state.google.mockImplementation(async (arg) => {
    if (arg === "choose")
      return {
        status: "ready",
        accounts: ["Home"],
        failed: [],
        calendars: [{ id: calendar, account: "Home", name: "Test", writable: true }],
      };
    if (!Array.isArray(arg)) return { status: "saved" };
    return {
      status: "ready",
      partial: false,
      events: [
        {
          id: version,
          version,
          calendar,
          title: "Example",
          day: "2030-01-01",
          start,
          end: start + 3600000,
          allDay: false,
        },
      ],
    };
  });
  mount();
  fireEvent.click(await screen.findByTestId("coordinator-brief-button"));
  fireEvent.click(await screen.findByText("defaultAssistant.briefing.settings"));
  fireEvent.click(await screen.findByText("defaultAssistant.rail.connections"));
  fireEvent.click(await screen.findByText("defaultAssistant.rail.calendar"));
  fireEvent.click(await screen.findByText("defaultAssistant.rail.googleCalendar"));
  fireEvent.click(await screen.findByText(/○ Home/));
  fireEvent.click(await screen.findByText("defaultAssistant.addEvent"));
  fireEvent.change(screen.getAllByRole("textbox")[0]!, { target: { value: "Demo" } });
  fireEvent.click(screen.getByText("defaultAssistant.saveEvent"));
  await waitFor(() =>
    expect(state.google).toHaveBeenCalledWith(
      expect.objectContaining({ action: "create", calendar, title: "Demo" }),
    ),
  );
  fireEvent.click(await screen.findByText("defaultAssistant.editEvent"));
  fireEvent.click(screen.getByText("defaultAssistant.deleteEvent"));
  expect(state.google).not.toHaveBeenCalledWith(expect.objectContaining({ action: "delete" }));
  fireEvent.click(screen.getByText("defaultAssistant.confirmEventDelete"));
  await waitFor(() =>
    expect(state.google).toHaveBeenCalledWith({ action: "delete", calendar, version }),
  );
});

it("starts on a fresh pin without opening settings, follows handoff and notifies without leaking text", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 25, 10, 0));
  state.notify.mockResolvedValue(true);
  state.fetchAgentTimeline.mockImplementation(async (agentId: string) => ({
    agentId,
    entries:
      agentId === "second"
        ? [
            {
              seqStart: 1,
              timestamp: new Date().toISOString(),
              item: { type: "user_message", text: "오늘 오전 10시 10분 네코 회의" },
            },
          ]
        : [],
  }));
  const background = () =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CoordinatorReminders />
      </QueryClientProvider>,
    );
  const view = background();
  await waitFor(() => expect(state.notify).toHaveBeenCalledTimes(1));
  expect(state.notify.mock.calls[0]?.[0].body).toContain("defaultAssistant.soonCount");
  expect(state.notify.mock.calls[0]?.[0].body).toContain("defaultAssistant.taskCount");
  expect(state.google).not.toHaveBeenCalled();
  expect(state.mac).not.toHaveBeenCalled();
  expect(JSON.stringify([...state.storage])).not.toContain("네코 회의");
  view.unmount();
  background();
  await waitFor(() =>
    expect(state.getDefaultAssistantConversation.mock.calls.length).toBeGreaterThanOrEqual(4),
  );
  expect(state.notify).toHaveBeenCalledTimes(1);
});

vi.mock("@/components/ui/pane-content-toolbar", () => ({ ToolbarButton: () => null }));
vi.mock("@/avatar/assets.web", () => ({ sunnyAssets: { portrait: "portrait.png" } }));
vi.mock("@/avatar/use-avatar-binding", () => ({
  useAvatarBinding: (_server: string, workspace: string, anchor: string) => ({
    scope:
      workspace === "initial" && anchor === "first"
        ? { serverId: "home", agentId: "second" }
        : null,
  }),
}));
vi.mock("@/avatar/canvas", () => ({ AvatarCanvas: () => <div data-testid="active-avatar" /> }));
it("keeps the profile on the pinned conversation across handoffs and opens account setup without reading calendars", async () => {
  state.invokePluginRpc.mockImplementation(async (_, method) =>
    method === "google.gmail.access"
      ? { grants: [], state: "inactive" }
      : { stage: "not-connected", route: "none", verification: "not-run" },
  );
  const { conversation } = await state.getDefaultAssistantConversation();
  const cache = new QueryClient();
  const profile = (
    serverId: string,
    target = {
      ...conversation,
      activeWorkspaceId: "current",
      segments: [
        { ...conversation.segments[0], workspaceId: "initial" },
        { ...conversation.segments[1], workspaceId: "current" },
      ],
    },
  ) => (
    <QueryClientProvider client={cache}>
      <CoordinatorRail workspaceId="workspace" serverId={serverId} conversation={target} />
    </QueryClientProvider>
  );
  const view = render(profile("home"));
  await screen.findByTestId("coordinator-rail");
  await screen.findByTestId("active-avatar");
  expect(screen.queryByText("defaultAssistant.connectMail")).toBeNull();
  expect(screen.queryByText("defaultAssistant.rail.calendar")).toBeNull();
  const portrait = screen.getByTestId("coordinator-avatar");
  expect(portrait.clientHeight).toBeGreaterThanOrEqual(280);
  expect(portrait.clientWidth).toBeGreaterThanOrEqual(300);
  expect(
    screen.getByTestId("lead-profile-identity").querySelector('[data-current-tone="identity"]'),
  ).toBeTruthy();
  expect(
    screen.getByTestId("lead-profile-memory").querySelector('[data-current-tone="memory"]'),
  ).toBeTruthy();
  expect(document.querySelector(".neko-panel-current:not([data-current-tone])")).toBeTruthy();
  await screen.findByText("Nova");
  expect(state.google).not.toHaveBeenCalled();
  state.fetchAgentTimeline.mockImplementation(async (agentId: string) => ({
    agentId,
    entries:
      agentId === "second"
        ? [
            "오늘 오후 3시 디자인 회의",
            "그 회의 끝났어",
            "좋아.",
            "✓ **SSD 용량 확인** — 여유 공간 512GB",
            "◐ **주말 여행 일정** — 교통편 확인 중",
          ].map((text, i) => ({
            seqStart: i + 1,
            timestamp: new Date(Date.now() - 1000 + i).toISOString(),
            turnId: String(i),
            item: { type: i >= 3 ? "assistant_message" : "user_message", text },
          }))
        : [],
  }));
  fireEvent.click(screen.getByText("defaultAssistant.rail.activity"));
  await screen.findByText("defaultAssistant.rail.finished");
  await screen.findByText("SSD 용량 확인");
  await screen.findByText(/여유 공간 512GB/);
  await screen.findByText("주말 여행 일정");
  expect(screen.queryByText("좋아.")).toBeNull();
  await screen.findByText("defaultAssistant.rail.calendar");
  fireEvent.click(await screen.findByRole("checkbox", { checked: true }));
  fireEvent.click(await screen.findByRole("checkbox", { checked: false }));
  await screen.findByRole("checkbox", { checked: true });
  fireEvent.click(await screen.findByText("defaultAssistant.connectMail"));
  await screen.findByText("defaultAssistant.rail.googleAccount");
  expect(screen.queryByText("defaultAssistant.rail.googleCalendar")).toBeNull();
  expect(screen.queryByText("defaultAssistant.promiseScope")).toBeNull();
  fireEvent.click(screen.getByText("defaultAssistant.rail.calendar"));
  await screen.findByText("defaultAssistant.rail.googleCalendar");
  expect(screen.queryByText("defaultAssistant.rail.macCalendar")).toBeNull();
  fireEvent.click(screen.getByText("defaultAssistant.rail.activity"));
  fireEvent.click(await screen.findByText("defaultAssistant.rail.calendar"));
  await screen.findByText("defaultAssistant.rail.googleCalendar");
  expect(screen.queryByText("defaultAssistant.rail.googleAccount")).toBeNull();
  expect(state.mac).not.toHaveBeenCalled();
  expect(state.google).not.toHaveBeenCalled();
  expect(state.open).not.toHaveBeenCalled();
  view.rerender(
    profile("home", {
      ...conversation,
      segments: [{ ...conversation.segments[0], agentId: "ordinary" }],
    }),
  );
  expect(screen.queryByTestId("coordinator-avatar")).toBeNull();
  view.rerender(profile("mini"));
  expect(screen.queryByTestId("coordinator-rail")).toBeNull();
});
it("matches arbitrary remembered interests while respecting exclusions and repeated titles", () => {
  const art = { title: "도예 전시회", url: "1" };
  expect(
    matchNews(
      [
        art,
        { ...art, url: "2" },
        { title: "IR 공고", url: "3" },
        { title: "Baseball season", url: "4" },
      ],
      ["도예에 관심이 있어", "Baseball", "Baseball 관심 없음"],
      "",
    ),
  ).toEqual([art]);
});

it("shows the delivered story and applies feedback without requesting another feed", async () => {
  const now = Date.now();
  const item = { title: "Blender export patch", url: "https://news.ycombinator.com/item?id=123" };
  state.storage.set(
    "feedback.watch",
    JSON.stringify({
      checked: now,
      next: now,
      morning: "",
      sent: [],
      issues: [],
      discoveries: [{ item, reason: "recent", topic: "blender", at: now }],
    }),
  );
  const cache = new QueryClient();
  const update = vi.fn();
  const prefs = agendaPrefs.parse({ history: true, news: true, calendars: [], done: [] });
  const card = (value: typeof prefs) => (
    <QueryClientProvider client={cache}>
      <News room="feedback" serverId="home" preview busy={false} prefs={value} update={update} />
    </QueryClientProvider>
  );
  const view = render(card(prefs));
  await screen.findByText(item.title);
  fireEvent.click(screen.getByText("defaultAssistant.pickLike"));
  const liked = { ...prefs, likedTopics: ["blender"] };
  expect(update).toHaveBeenCalledWith(expect.objectContaining(liked));
  view.rerender(card(liked));
  fireEvent.click(screen.getByText("defaultAssistant.pickMute"));
  const muted = { ...prefs, likedTopics: [], mutedTopics: ["blender"] };
  expect(update).toHaveBeenLastCalledWith(muted);
  view.rerender(card(muted));
  expect(screen.queryByText(item.title)).toBeNull();
});

it("can re-enable model check-ins on the active coordinator after an opt-out", async () => {
  state.manageOwnerMemory.mockResolvedValue({
    enabled: true,
    proactive: { enabled: true, revision: 7, reviewEnabled: false, current: null },
  });
  mount();
  fireEvent.click(await screen.findByTestId("coordinator-brief-button"));
  fireEvent.click(await screen.findByText("defaultAssistant.briefing.settings"));
  const button = await screen.findByTestId("brief-review");
  expect(state.manageOwnerMemory).toHaveBeenCalledTimes(1);
  fireEvent.click(button);
  await waitFor(() =>
    expect(state.manageOwnerMemory).toHaveBeenCalledWith(
      { kind: "proactive-toggle", enabled: true, review: true, revision: 7 },
      "second",
    ),
  );
});

it.each([
  [true, 0, false, true],
  [true, 2, false, false],
  [false, 0, false, false],
  [true, 0, undefined, false],
] as const)(
  "initializes pinned review only on a fresh compatible host (memory %s, revision %s, review %s)",
  async (enabled, revision, reviewEnabled, shouldStart) => {
    state.manageOwnerMemory.mockResolvedValue({
      enabled,
      proactive: { enabled: false, revision, reviewEnabled },
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CoordinatorReminders />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(state.manageOwnerMemory).toHaveBeenCalledWith({ kind: "proactive-read" }),
    );
    if (shouldStart)
      await waitFor(() =>
        expect(state.manageOwnerMemory).toHaveBeenCalledWith(
          { kind: "proactive-toggle", enabled: true, review: true, revision: 0 },
          "second",
        ),
      );
    expect(state.manageOwnerMemory).toHaveBeenCalledTimes(shouldStart ? 2 : 1);
  },
);

it("opens one calendar entry on Mac and only requests the selected source", async () => {
  state.platform = "darwin";
  state.mac.mockResolvedValue({ status: "ready", calendars: [] });
  mount();
  fireEvent.click(await screen.findByTestId("coordinator-brief-button"));
  fireEvent.click(await screen.findByText("defaultAssistant.briefing.settings"));
  fireEvent.click(await screen.findByText("defaultAssistant.rail.connections"));
  const entry = await screen.findByText("defaultAssistant.rail.calendar");
  expect(screen.queryByText("defaultAssistant.rail.googleCalendar")).toBeNull();
  expect(screen.queryByText("defaultAssistant.rail.macCalendar")).toBeNull();
  fireEvent.click(entry);
  await screen.findByText("defaultAssistant.rail.googleCalendar");
  const local = await screen.findByText("defaultAssistant.rail.macCalendar");
  expect(state.mac).not.toHaveBeenCalled();
  fireEvent.click(local);
  await screen.findByText("defaultAssistant.calendarEmpty");
  expect(state.mac).toHaveBeenCalledWith("choose");
  expect(state.google).not.toHaveBeenCalled();
});

function coordinatorHost(serverId: string, name: string, archived = false) {
  state.hosts.push({ serverId, label: serverId });
  state.sessions[serverId] = {
    agents: new Map([
      [
        "first",
        {
          id: "first",
          workspaceId: "w",
          title: name,
          status: "closed",
          archivedAt: archived ? new Date() : null,
          labels: { "paseo.role": "assistant", "neko.coordinator": "true" },
          cwd: "/private/assistant/" + "a".repeat(24),
        },
      ],
    ]),
  };
}
it("reuses the only shared closed coordinator without creating or relabeling it", async () => {
  state.saved = null;
  coordinatorHost("book", "Sunny");
  coordinatorHost("retired", "Old", true);
  mount();
  fireEvent.click(await screen.findByText("Sunny"));
  await waitFor(() =>
    expect(state.open).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: "book",
        conversation: expect.objectContaining({ activeAgentId: "second" }),
      }),
    ),
  );
  expect(state.updateAgent).not.toHaveBeenCalled();
  expect(JSON.parse(state.saved ?? "null")).toEqual({
    serverId: "book",
    agentId: "first",
    name: "Sunny",
  });
});
it("offers separate host coordinators before creation and remembers the chosen host", async () => {
  state.saved = null;
  coordinatorHost("book", "Sunny");
  coordinatorHost("mini", "Luna");
  mount();
  const row = screen.getByTestId("sidebar-coordinator") as HTMLButtonElement;
  await waitFor(() => expect(row.disabled).toBe(false));
  fireEvent.click(row);
  expect(await screen.findByText(/Sunny · first/)).toBeTruthy();
  fireEvent.click(await screen.findByText(/Luna · first/));
  await waitFor(() =>
    expect(state.open).toHaveBeenCalledWith(expect.objectContaining({ serverId: "mini" })),
  );
  expect(state.updateAgent).not.toHaveBeenCalled();
});
it("does not replace an offline pin with another host's coordinator", async () => {
  state.offline.add("home");
  coordinatorHost("book", "Sunny");
  mount();
  await screen.findByText("Nova");
  fireEvent.click(screen.getByTestId("sidebar-coordinator"));
  await screen.findByText(/Sunny · first/);
  expect(state.saved).toBe(pin);
  expect(state.open).not.toHaveBeenCalled();
});

it("allows pairing a missing host without creating a local duplicate", async () => {
  state.saved = null;
  const add = vi.fn();
  mount(add);
  const row = screen.getByTestId("sidebar-coordinator") as HTMLButtonElement;
  await waitFor(() => expect(row.disabled).toBe(false));
  fireEvent.click(row);
  fireEvent.click(await screen.findByText("settings.addHost"));
  expect(add).toHaveBeenCalledOnce();
  expect(state.saved).toBeNull();
  expect(state.updateAgent).not.toHaveBeenCalled();
});

it("shows unread replies beside the name independently of briefing issues", async () => {
  const room = JSON.parse(pin);
  noteReply(room, "second", "one");
  noteReply(room, "second", "two");
  try {
    mount();
    const badge = await screen.findByTestId("coordinator-unread");
    expect(badge.textContent).toBe("2");
    expect(screen.getByTestId("sidebar-coordinator").contains(badge)).toBe(true);
    expect(screen.getByTestId("coordinator-brief-button").contains(badge)).toBe(false);
  } finally {
    useCoordinatorInbox.setState({ rooms: {} });
  }
});

it("pairs only a confirmed registered host and never creates a replacement lead", async () => {
  const { confirmDialog } = await import("@/utils/confirm-dialog");
  state.hosts.push({ serverId: "mini", label: "Mac mini" });
  state.getLastServerInfoMessage.mockReturnValue({ features: { reciprocalHosts: true } });
  state.listHosts.mockResolvedValue({
    hosts: [{ registrationId: "reg", serverId: "mini", status: "online", reverseAccess: false }],
  });
  state.setReciprocalHost.mockResolvedValue("connecting");
  vi.mocked(confirmDialog).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  mount();
  await screen.findByText("Nova");
  fireEvent.click(screen.getByTestId("coordinator-settings"));
  const button = await screen.findByText("defaultAssistant.connectDevice");
  fireEvent.click(button);
  await waitFor(() => expect(confirmDialog).toHaveBeenCalledTimes(1));
  expect(state.setReciprocalHost).not.toHaveBeenCalled();
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button);
  await screen.findByText("defaultAssistant.pairSaved");
  expect(state.setReciprocalHost).toHaveBeenCalledWith("reg", "mini", true);
  expect(state.updateAgent).not.toHaveBeenCalled();
  state.getLastServerInfoMessage.mockReset();
});
