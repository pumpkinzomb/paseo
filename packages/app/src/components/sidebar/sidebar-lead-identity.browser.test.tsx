import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HostIdentity, SidebarLeadIdentitySheet } from "./sidebar-lead-identity";
const defaultPersona = "Your name is Sunny (써니).";
const state = vi.hoisted(() => ({
  connected: true,
  supported: true,
  persona: "Sunny original",
  latest: "Sunny original",
  get: vi.fn(),
  patch: vi.fn(),
  confirm: vi.fn(),
  memory: vi.fn(),
  on: vi.fn(),
}));
vi.mock("react-i18next", async (original) => ({
  ...(await original<typeof import("react-i18next")>()),
  useTranslation: () => ({
    i18n: { language: "en" },
    t: (key: string, values?: { count: number; maximum: number }) =>
      key === "leadIdentity.characterCount" && values ? `${values.count} / ${values.maximum}` : key,
  }),
}));
vi.mock("@/constants/layout", async (original) => ({
  ...(await original<typeof import("@/constants/layout")>()),
  useIsCompactFormFactor: () => false,
}));
vi.mock("@/runtime/host-features", () => ({ useHostFeature: () => state.supported }));
vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => [{ serverId: "host", label: "Mac" }],
  useHostRuntimeIsConnected: () => state.connected,
  useHostRuntimeClient: () => ({
    getDaemonConfig: state.get,
    patchDaemonConfig: state.patch,
    manageOwnerMemory: state.memory,
    on: state.on,
  }),
}));
vi.mock("@/data/query", () => ({
  useFetchQuery: () => ({
    data: { leadPersona: state.persona },
    isFetchedAfterMount: true,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: state.confirm }));
vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({
    children,
    header,
    footer,
    onClose,
  }: {
    children: React.ReactNode;
    header: { subtitle?: React.ReactNode };
    footer?: React.ReactNode;
    onClose(): void;
  }) => (
    <section>
      <div data-testid="identity-subtitle">{header.subtitle}</div>
      <button type="button" onClick={onClose}>
        Close
      </button>
      {children}
      {footer}
    </section>
  ),
}));
vi.mock("@/components/ui/form-field", () => ({
  Field: ({ children, error }: { children: React.ReactNode; error: string }) => (
    <div>
      {children}
      {error}
    </div>
  ),
  FormTextInput: ({
    initialValue,
    resetKey,
    onChangeText,
    editable,
  }: {
    initialValue: string;
    resetKey: number;
    onChangeText(value: string): void;
    editable: boolean;
  }) => {
    const change = React.useCallback(
      (event: React.ChangeEvent<HTMLTextAreaElement>) => onChangeText(event.target.value),
      [onChangeText],
    );
    return (
      <textarea
        key={resetKey}
        aria-label="Identity"
        defaultValue={initialValue}
        disabled={!editable}
        onChange={change}
      />
    );
  },
}));
beforeEach(() => {
  state.on.mockReset().mockReturnValue(() => {});
  vi.stubGlobal("React", React);
  state.connected = true;
  state.supported = true;
  state.persona = "Sunny original";
  state.latest = state.persona;
  state.get.mockReset().mockImplementation(async () => ({ config: { leadPersona: state.latest } }));
  state.patch.mockReset().mockImplementation(async ({ leadPersona }: { leadPersona: string }) => ({
    config: { leadPersona: leadPersona || defaultPersona },
  }));
  state.confirm.mockReset().mockResolvedValue(true);
  state.memory.mockReset().mockResolvedValue({ revision: 0, enabled: true, entries: [] });
});
afterEach(cleanup);
it("saves a common identity and restores the daemon default", async () => {
  render(<SidebarLeadIdentitySheet visible onClose={vi.fn()} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Sunny edited" } });
  fireEvent.click(screen.getByText("leadIdentity.save"));
  await waitFor(() => expect(state.patch).toHaveBeenCalledWith({ leadPersona: "Sunny edited" }));
  await screen.findByText("leadIdentity.saved");
  state.latest = "Sunny edited";
  fireEvent.click(screen.getByText("leadIdentity.reset"));
  await waitFor(() => expect(state.patch).toHaveBeenCalledWith({ leadPersona: "" }));
  await waitFor(() =>
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(defaultPersona),
  );
});
it("shows the daemon default and does not require saving on a new host", () => {
  state.persona = defaultPersona;
  state.latest = defaultPersona;
  const close = vi.fn();
  render(<SidebarLeadIdentitySheet visible onClose={close} />);
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(defaultPersona);
  expect(screen.getByText("leadIdentity.optional")).toBeTruthy();
  fireEvent.click(screen.getByText("Close"));
  expect(close).toHaveBeenCalled();
  expect(state.patch).not.toHaveBeenCalled();
});
it("keeps unsaved text on disconnection and refuses a stale overwrite", async () => {
  const close = vi.fn();
  const view = render(<SidebarLeadIdentitySheet visible onClose={close} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Unsaved" } });
  state.connected = false;
  view.rerender(<SidebarLeadIdentitySheet visible onClose={close} />);
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Unsaved");
  expect(screen.getByText("leadIdentity.offline")).toBeTruthy();
  state.connected = true;
  state.latest = "Changed elsewhere";
  view.rerender(<SidebarLeadIdentitySheet visible onClose={close} />);
  fireEvent.click(screen.getByText("leadIdentity.save"));
  await screen.findByText("leadIdentity.conflict");
  expect(state.patch).not.toHaveBeenCalled();
  state.confirm.mockResolvedValue(false);
  fireEvent.click(screen.getByText("Close"));
  await waitFor(() => expect(state.confirm).toHaveBeenCalled());
  expect(close).not.toHaveBeenCalled();
});
it("reopening a dismissed sheet discards only its unsaved draft", () => {
  const close = vi.fn();
  const view = render(<SidebarLeadIdentitySheet visible onClose={close} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Unsaved" } });
  view.rerender(<SidebarLeadIdentitySheet visible={false} onClose={close} />);
  state.persona = "Newest saved identity";
  view.rerender(<SidebarLeadIdentitySheet visible onClose={close} />);
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Newest saved identity");
});

it("wraps the host subtitle in themed Text rather than a raw View text node", () => {
  render(<SidebarLeadIdentitySheet visible onClose={vi.fn()} />);
  const subtitle = screen.getByTestId("identity-subtitle");
  expect(subtitle.textContent).toBe("Mac");
  expect(subtitle.firstChild?.nodeType).toBe(Node.ELEMENT_NODE);
  expect(getComputedStyle(subtitle.firstElementChild!).color).not.toBe("rgb(0, 0, 0)");
});

it("updates the character count while editing without saving", () => {
  render(<SidebarLeadIdentitySheet visible onClose={vi.fn()} />);
  expect(screen.getByTestId("lead-identity-character-count").textContent).toBe("14 / 12000");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "써니 hello" } });
  expect(screen.getByTestId("lead-identity-character-count").textContent).toBe("8 / 12000");
  expect(state.patch).not.toHaveBeenCalled();
});

it("edits owner memory with the current revision and shows its source", async () => {
  state.memory.mockImplementation(async (operation) =>
    operation.kind === "read"
      ? {
          revision: 4,
          enabled: true,
          entries: [
            {
              key: "style",
              text: "brief",
              updatedAt: "2026-12-04T00:00:00.000Z",
              source: { kind: "conversation" },
            },
          ],
        }
      : { revision: 5, enabled: true, entries: [] },
  );
  render(<SidebarLeadIdentitySheet visible onClose={vi.fn()} />);
  fireEvent.click(screen.getByText("leadIdentity.memory.title"));
  await screen.findByText("style");
  await screen.findByText("brief");
  expect(screen.getByText(/leadIdentity.memory.chatSource/)).toBeTruthy();
  expect(screen.queryByTestId("lead-memory-editor")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByText("leadIdentity.memory.edit"));
  fireEvent.change(screen.getAllByRole("textbox")[1], { target: { value: "two sentences" } });
  fireEvent.click(screen.getByText("leadIdentity.save"));
  await waitFor(() =>
    expect(state.memory).toHaveBeenCalledWith({
      kind: "save",
      key: "style",
      text: "two sentences",
      revision: 4,
    }),
  );
  await waitFor(() => expect(screen.queryByTestId("lead-memory-editor")).toBeNull());
});

it("does not offer the retired topic catalog even on an older host", async () => {
  state.memory.mockResolvedValue({
    revision: 1,
    enabled: true,
    entries: [],
    proactive: { enabled: true, publicEnabled: true, revision: 1, current: null },
  });
  render(
    <HostIdentity
      serverId="host"
      name="Mac"
      initialSection="memory"
      showProactive
      onClose={vi.fn()}
    />,
  );
  await screen.findByTestId("owner-proactive-settings");
  expect(screen.queryByText("leadIdentity.proactive.disablePublic")).toBeNull();
});
it("uses themed foreground and surfaces for Personal Memory copy and suggestions", async () => {
  state.memory.mockResolvedValue({
    revision: 1,
    enabled: true,
    entries: [
      {
        key: "style",
        text: "brief",
        updatedAt: "2026-12-04T00:00:00.000Z",
        source: { kind: "settings" },
      },
    ],
    proactive: { enabled: false, publicEnabled: false, revision: 1, current: null },
  });
  render(<SidebarLeadIdentitySheet visible onClose={vi.fn()} />);
  fireEvent.click(screen.getByText("leadIdentity.memory.title"));
  const entry = await screen.findByText("brief");
  const read = (text: string) => getComputedStyle(screen.getByText(text)).color;
  expect(getComputedStyle(entry).color).toBe("rgb(17, 17, 17)");
  expect(screen.queryByTestId("owner-proactive-settings")).toBeNull();
  expect(read("leadIdentity.memory.scope")).toBe("rgb(102, 102, 102)");
  const host = screen.getAllByTestId("identity-subtitle").at(-1);
  expect(getComputedStyle(host!.firstElementChild!).color).toBe("rgb(102, 102, 102)");
});

it("opens host memory directly and edits the loaded revision without loading identity", async () => {
  const close = vi.fn();
  state.memory.mockResolvedValue({
    revision: 17,
    enabled: true,
    entries: [
      {
        key: "tone",
        text: "concise",
        updatedAt: "2026-12-12T00:00:00Z",
        source: { kind: "settings" },
      },
    ],
  });
  render(<HostIdentity serverId="host" name="Mac" initialSection="memory" onClose={close} />);
  await screen.findByText("tone");
  await screen.findByText("concise");
  expect(state.memory).toHaveBeenCalledWith({ kind: "read" });
  expect(state.get).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("leadIdentity.memory.delete"));
  await waitFor(() =>
    expect(state.memory).toHaveBeenCalledWith({ kind: "remove", key: "tone", revision: 17 }),
  );
  fireEvent.click(screen.getByText("Close"));
  expect(close).toHaveBeenCalled();
});

it("distinguishes an unavailable owner connection from empty personal memory", async () => {
  state.memory.mockRejectedValue(
    new Error("Open the direct native owner connection to manage memory."),
  );
  render(<HostIdentity serverId="host" name="Mac" initialSection="memory" onClose={vi.fn()} />);
  expect(await screen.findByText("avatar.memoryOwnerRequired")).toBeTruthy();
  expect(screen.queryByTestId("lead-memory-empty")).toBeNull();
  state.memory.mockResolvedValue({ revision: 0, enabled: true, entries: [] });
  fireEvent.click(screen.getByText("leadIdentity.retry"));
  expect(await screen.findByTestId("lead-memory-empty")).toBeTruthy();
});

it("shows an empty memory state first and opens an add editor without saving on cancel", async () => {
  state.memory.mockResolvedValue({ revision: 0, enabled: true, entries: [] });
  render(<HostIdentity serverId="host" name="Mac" initialSection="memory" onClose={vi.fn()} />);
  expect(await screen.findByTestId("lead-memory-empty")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByTestId("lead-memory-add"));
  expect(screen.getByTestId("lead-memory-editor")).toBeTruthy();
  expect(screen.getAllByRole("textbox")).toHaveLength(2);
  fireEvent.change(screen.getAllByRole("textbox")[0], { target: { value: "Language" } });
  fireEvent.change(screen.getAllByRole("textbox")[1], { target: { value: "Korean" } });
  fireEvent.click(screen.getByText("leadIdentity.cancel"));
  expect(screen.queryByTestId("lead-memory-editor")).toBeNull();
  expect(screen.getByTestId("lead-memory-empty")).toBeTruthy();
  expect(state.memory.mock.calls).toEqual([[{ kind: "read" }]]);
});

it("shows actionable memory gaps without displaying prompts or compactions", async () => {
  state.memory.mockResolvedValue({
    revision: 0,
    enabled: true,
    entries: [],
    context: {
      scope: "conversation",
      pending: 1,
      gapCount: 1,
      gaps: [
        {
          id: "a".repeat(64),
          provider: "codex",
          from: "2026-01-01T00:00:00Z",
          to: "2026-01-01T00:01:00Z",
          reason: "failed",
        },
      ],
      recovery: { examined: 88, eligible: 4, saved: 1, conflicts: 1 },
      episodes: [{ at: "2026-01-01T00:00:00Z", requests: ["recent example"] }],
      compactions: [
        { at: "2026-01-01T01:00:00Z", requests: ["before compaction"] },
        { at: "2026-01-01T00:00:00Z", summary: "actual provider summary", requests: [] },
      ],
    },
  });
  render(
    <HostIdentity
      memoryAgentId="lead-1"
      serverId="host"
      name="Mac"
      initialSection="memory"
      onClose={vi.fn()}
    />,
  );
  await screen.findByTestId("lead-memory-empty");
  expect(screen.getByText(/codex.*leadIdentity.history.gap_failed/)).toBeTruthy();
  expect(screen.getByText("leadIdentity.history.retryHint")).toBeTruthy();
  expect(screen.queryByText("leadIdentity.history.recovery")).toBeNull();
  expect(state.memory).toHaveBeenCalledWith({ kind: "read" }, "lead-1");
  expect(screen.queryByText(/recent example/)).toBeNull();
  expect(screen.queryByText(/before compaction/)).toBeNull();
  expect(screen.queryByText("leadIdentity.history.compactions")).toBeNull();
  expect(screen.queryByText("actual provider summary")).toBeNull();
});

it("protects existing notebook keys during manual entry", async () => {
  const data = {
    revision: 4,
    enabled: true,
    entries: [
      {
        key: "Style",
        text: "Concise",
        source: { kind: "settings" },
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    context: { scope: "conversation", insights: [], pending: 0, episodes: [], compactions: [] },
  };
  state.memory.mockResolvedValue(data);
  render(
    <HostIdentity
      serverId="host"
      memoryAgentId="lead-2"
      name="Mac"
      initialSection="memory"
      onClose={vi.fn()}
    />,
  );
  fireEvent.click(await screen.findByTestId("lead-memory-add"));
  const keyField = screen.getAllByRole("textbox")[0];
  fireEvent.change(keyField, { target: { value: " Ｓtyle " } });
  expect(await screen.findByText("leadIdentity.history.duplicate")).toBeTruthy();
  fireEvent.click(screen.getByText("leadIdentity.save"));
  expect(state.memory).toHaveBeenCalledTimes(1);
  fireEvent.change(keyField, { target: { value: "Hobby" } });
  fireEvent.change(screen.getAllByRole("textbox")[1], { target: { value: "수영을 좋아함" } });
  fireEvent.click(screen.getByText("leadIdentity.save"));
  await waitFor(() =>
    expect(state.memory).toHaveBeenCalledWith(
      { kind: "save", key: "Hobby", text: "수영을 좋아함", revision: 4 },
      "lead-2",
    ),
  );
});

it("looks up other notebooks on demand only, showing sources and offline hosts", async () => {
  const data = {
    revision: 1,
    entries: [],
    enabled: true,
    context: { scope: "personal", canSearchLeads: true, episodes: [], compactions: [], pending: 0 },
  };
  state.memory.mockResolvedValueOnce(data).mockResolvedValue({
    ...data,
    linked: {
      hits: [
        {
          host: "Mini",
          lead: "Studio",
          key: "Render",
          text: "Use 24 fps",
          updatedAt: "2026-01-01T00:00:00.000Z",
          score: 1,
          aging: false,
        },
      ],
      more: false,
      unavailable: ["Offline"],
    },
  });
  render(
    <HostIdentity
      serverId="home"
      name="Sunny"
      memoryAgentId="coordinator"
      initialSection="memory"
      onClose={vi.fn()}
    />,
  );
  await screen.findByTestId("linked-lead-memory");
  expect(state.memory).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getAllByRole("textbox")[0], { target: { value: "Render" } });
  fireEvent.click(await screen.findByText("leadIdentity.history.search"));
  expect(await screen.findByText("Mini · Studio")).toBeTruthy();
  expect(screen.getByText("Use 24 fps")).toBeTruthy();
  expect(screen.getByText(/Offline/)).toBeTruthy();
  expect(state.memory).toHaveBeenLastCalledWith(
    { kind: "read", search: { query: "Render", page: 0, automatic: false } },
    "coordinator",
  );
});

it("hides obsolete keyword notes from older daemons in both list and map", async () => {
  state.memory.mockResolvedValue({
    revision: 7,
    enabled: true,
    entries: [
      {
        key: "Topic · 지형",
        text: "여러 차례 대화한 주제는 ‘지형’입니다.",
        updatedAt: "2026-12-04T00:00:00.000Z",
        source: { kind: "conversation", agentId: "a" },
      },
    ],
  });
  render(<SidebarLeadIdentitySheet visible onClose={vi.fn()} />);
  fireEvent.click(screen.getByText("leadIdentity.memory.title"));
  expect(await screen.findByTestId("lead-memory-empty")).toBeTruthy();
  expect(screen.queryByText("Topic · 지형")).toBeNull();
  expect(screen.queryByTestId("memory-map-toggle")).toBeNull();
  expect(state.memory).toHaveBeenCalledTimes(1);
});

it("opens the notebook map, follows a link and edits the selected memory without saving on view", async () => {
  state.memory.mockResolvedValue({
    revision: 7,
    enabled: true,
    entries: ["one", "two"].map((key) => ({
      key,
      text: key === "one" ? "[[two]]" : "[[gone]]",
      updatedAt: "2026-12-04T00:00:00.000Z",
      source: { kind: "settings" },
    })),
  });
  render(<SidebarLeadIdentitySheet visible onClose={vi.fn()} />);
  fireEvent.click(screen.getByText("leadIdentity.memory.title"));
  fireEvent.click(await screen.findByTestId("memory-map-toggle"));
  await waitFor(() =>
    expect(screen.getByTestId("memory-canvas").querySelector("canvas")).toBeTruthy(),
  );
  fireEvent.click(await screen.findByTestId("memory-point-0"));
  fireEvent.click(screen.getByText(/━\s+two/));
  expect(screen.getByText(/leadIdentity.history.missing.*gone/)).toBeTruthy();
  fireEvent.click(screen.getByTestId("memory-map-edit"));
  expect(screen.getByDisplayValue("[[gone]]")).toBeTruthy();
  expect(state.memory.mock.calls.every(([op]) => op.kind === "read")).toBe(true);
});

it("opens a notebook without requiring review or manual recovery", async () => {
  const entry = {
    key: "One",
    text: "Example",
    source: { kind: "settings" },
    updatedAt: "2026-12-04T00:00:00.000Z",
  };
  const old = {
    key: "Topic · 지형",
    text: "여러 차례 대화한 주제는 ‘지형’입니다.",
    source: { kind: "conversation", agentId: "a" },
    updatedAt: entry.updatedAt,
  };
  const context = {
    scope: "conversation",
    pending: 0,
    episodes: [],
    compactions: [],
    insights: [],
  };
  state.memory.mockResolvedValue({
    revision: 7,
    enabled: true,
    entries: [...Array(26).fill(old), entry],
    context,
  });
  render(
    <HostIdentity
      serverId="home"
      name="Test"
      memoryAgentId="local"
      initialSection="memory"
      onClose={vi.fn()}
    />,
  );
  expect((await screen.findByTestId("memory-map-toggle")).textContent).toContain("· 1");
  expect(screen.queryByTestId("memory-map-excluded")).toBeNull();
  expect(screen.queryByText(old.key)).toBeNull();
  expect(screen.getByText(entry.text)).toBeTruthy();
  expect(screen.queryByText("leadIdentity.history.nextPage")).toBeNull();
  expect(state.memory).toHaveBeenCalledTimes(1);
  expect(state.memory).toHaveBeenCalledWith({ kind: "read" }, "local");
  expect(screen.queryByTestId("memory-map-repair")).toBeNull();
  expect(screen.queryByText("leadIdentity.history.review")).toBeNull();
});

it("shows an empty notebook for legacy keywords alone without changing the stored data", async () => {
  state.memory.mockResolvedValue({
    revision: 1,
    enabled: true,
    entries: [
      {
        key: "Topic · terrain",
        text: "Recurring conversation topic: terrain.",
        source: { kind: "conversation", agentId: "a" },
        updatedAt: "2026-12-01T00:00:00Z",
      },
    ],
  });
  render(
    <HostIdentity
      serverId="home"
      name="Test"
      memoryAgentId="local"
      initialSection="memory"
      onClose={vi.fn()}
    />,
  );
  expect(await screen.findByTestId("lead-memory-empty")).toBeTruthy();
  expect(screen.queryByTestId("memory-map-toggle")).toBeNull();
  expect(state.memory.mock.calls).toEqual([[{ kind: "read" }, "local"]]);
});

it("puts recent saved content first and retains meaningful short and edited notes", async () => {
  state.memory.mockResolvedValue({
    revision: 1,
    enabled: true,
    entries: [
      {
        key: "Theme",
        text: "Dark",
        source: { kind: "settings" },
        updatedAt: "2026-12-01T00:00:00Z",
      },
      {
        key: "Topic · terrain",
        text: "Use a low horizon.",
        source: { kind: "conversation", agentId: "a" },
        updatedAt: "2026-12-05T00:00:00Z",
      },
    ],
  });
  render(
    <HostIdentity
      serverId="home"
      name="Test"
      memoryAgentId="local"
      initialSection="memory"
      onClose={vi.fn()}
    />,
  );
  const first = await screen.findByText("Use a low horizon.");
  expect(
    first.compareDocumentPosition(screen.getByText("Dark")) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it("pages through long notebooks without changing the full map or writing memory", async () => {
  const entries = Array.from({ length: 26 }, (_, i) => ({
    key: "Preference " + i,
    text: "Choice " + i,
    source: { kind: "settings" },
    updatedAt: "2026-12-04T00:00:00.000Z",
  }));
  state.memory.mockResolvedValue({ revision: 7, enabled: true, entries });
  render(
    <HostIdentity
      serverId="home"
      name="Test"
      memoryAgentId="local"
      initialSection="memory"
      onClose={vi.fn()}
    />,
  );
  expect(await screen.findByText("Preference 0")).toBeTruthy();
  expect(screen.queryByText("Preference 25")).toBeNull();
  expect(screen.queryByText("Preference 3")).toBeNull();
  fireEvent.click(screen.getByTestId("more-memories"));
  expect(await screen.findByText("Preference 5")).toBeTruthy();
  expect(screen.queryByText("Preference 6")).toBeNull();
  expect(screen.getByTestId("memory-map-toggle").textContent).toContain("· 26");

  expect(await screen.findByText("Preference 0")).toBeTruthy();
  expect(state.memory).toHaveBeenCalledTimes(1);
});

it("refreshes the open notebook once when its lead finishes repairing it", async () => {
  state.memory
    .mockResolvedValueOnce({ revision: 1, enabled: true, entries: [] })
    .mockResolvedValue({
      revision: 2,
      enabled: true,
      entries: [
        {
          key: "Subtitle",
          text: "Use large subtitles",
          source: { kind: "settings" },
          updatedAt: "2026-12-05T00:00:00Z",
        },
      ],
    });
  render(
    <HostIdentity
      serverId="home"
      name="Test"
      memoryAgentId="local"
      initialSection="memory"
      onClose={vi.fn()}
    />,
  );
  await screen.findByTestId("lead-memory-empty");
  const update = state.on.mock.calls.at(-1)![1];
  const send = (id: string, status: string) =>
    update({ payload: { kind: "upsert", agent: { id, status } } });
  send("other", "running");
  send("other", "idle");
  expect(state.memory).toHaveBeenCalledTimes(1);
  send("local", "running");
  send("local", "idle");
  send("local", "idle");
  expect(await screen.findByText("Use large subtitles")).toBeTruthy();
  expect(screen.getByTestId("memory-map-toggle").textContent).toContain("· 1");
  expect(state.memory).toHaveBeenCalledTimes(2);
});

it.each(["gap", "history", "failed-gaps"] as const)(
  "shows progress and retries the selected %s once",
  async (kind) => {
    const repair = {
      running: false,
      error: false,
      phase: "paused",
      total: 954,
      processed: 32,
      reviewed: 0,
      excluded: 32,
      remaining: 922,
      saved: 0,
      failed: 2,
      failedGaps: 15,
    };
    const gap = {
      id: "b".repeat(64),
      provider: "claude",
      reason: "failed",
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-01T00:01:00Z",
    };
    const data = {
      revision: 7,
      enabled: true,
      entries: [],
      context: {
        scope: "conversation",
        pending: 0,
        episodes: [],
        compactions: [],
        gaps: [gap],
        gapCount: 1,
        repair,
      },
    };
    state.memory.mockResolvedValueOnce(data).mockResolvedValue({
      ...data,
      context: { ...data.context, repair: { ...repair, running: true } },
    });
    render(
      <HostIdentity
        memoryAgentId="lead-1"
        serverId="host"
        name="Mac"
        initialSection="memory"
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText(/32 \/ 954/)).toBeTruthy();
    const button = screen.getByText(
      {
        gap: "leadIdentity.history.retryGap",
        history: "leadIdentity.history.retryFailed",
        "failed-gaps": "leadIdentity.history.retryAll",
      }[kind],
    );
    fireEvent.click(button);
    expect(await screen.findByText("leadIdentity.history.phase_pending")).toBeTruthy();
    expect(
      screen.getByRole("progressbar", { name: "leadIdentity.history.phase_pending" }),
    ).toBeTruthy();
    expect(state.memory).toHaveBeenCalledWith(
      {
        kind: "retry-memory",
        revision: 7,
        target: kind === "gap" ? { kind, id: gap.id } : { kind },
      },
      "lead-1",
    );
    expect(state.memory).toHaveBeenCalledTimes(2);
  },
);

it("keeps the saved history position and spins through a resume request, then unlocks on failure", async () => {
  const data = {
    revision: 7,
    enabled: true,
    entries: [],
    context: {
      scope: "conversation",
      pending: 0,
      episodes: [],
      compactions: [],
      gaps: [],
      repair: {
        running: false,
        error: false,
        phase: "paused",
        total: 1151,
        scanned: 360,
        processed: 0,
        remaining: 1151,
        reviewed: 0,
        excluded: 0,
        saved: 0,
        failed: 0,
      },
    },
  };
  let reject!: (e: Error) => void;
  state.memory.mockResolvedValueOnce(data).mockImplementationOnce(
    () =>
      new Promise((_, r) => {
        reject = r;
      }),
  );
  render(
    <HostIdentity
      memoryAgentId="lead-1"
      serverId="host"
      name="Mac"
      initialSection="memory"
      onClose={vi.fn()}
    />,
  );
  const resume = await screen.findByText("leadIdentity.history.resumeRepair");
  const spinner = () =>
    screen.queryByRole("progressbar", { name: "leadIdentity.history.phase_pending" });
  expect(spinner()).toBeNull();
  fireEvent.click(resume);
  expect(await screen.findByText("leadIdentity.history.phase_pending")).toBeTruthy();
  expect(spinner()).toBeTruthy();
  expect(screen.getByText(/360 \/ 1151 · 31%/)).toBeTruthy();
  expect(screen.getByText(/leadIdentity.history.recheckCount/)).toBeTruthy();
  reject(Error("offline"));
  expect(await screen.findByText("leadIdentity.history.resumeRepair")).toBeTruthy();
  expect(spinner()).toBeNull();
});

it("reads the live scan position after reopening without starting another recovery", async () => {
  const snapshot = (running: boolean, scanned: number) => ({
    revision: 7,
    enabled: true,
    entries: [],
    context: {
      scope: "conversation",
      pending: 0,
      episodes: [],
      compactions: [],
      gaps: [],
      repair: {
        running,
        error: false,
        phase: "pending",
        total: 1151,
        scanned,
        processed: 12,
        remaining: 1139,
        reviewed: 12,
        excluded: 0,
        saved: 0,
        failed: 0,
      },
    },
  });
  state.memory
    .mockResolvedValueOnce(snapshot(true, 415))
    .mockResolvedValueOnce(snapshot(true, 440))
    .mockResolvedValueOnce(snapshot(false, 440));
  const open = () =>
    render(
      <HostIdentity
        memoryAgentId="lead-1"
        serverId="host"
        name="Mac"
        initialSection="memory"
        onClose={vi.fn()}
      />,
    );
  const first = open();
  expect(await screen.findByText(/415 \/ 1151 · 36%/)).toBeTruthy();
  first.unmount();
  const second = open();
  expect(await screen.findByText(/440 \/ 1151 · 38%/)).toBeTruthy();
  expect(
    screen.getByRole("progressbar", { name: "leadIdentity.history.phase_pending" }),
  ).toBeTruthy();
  second.unmount();
  open();
  expect(await screen.findByText("leadIdentity.history.phase_waiting")).toBeTruthy();
  expect(screen.queryByText("leadIdentity.history.phase_paused")).toBeNull();
  expect(state.memory.mock.calls.every(([operation]) => operation.kind === "read")).toBe(true);
});
