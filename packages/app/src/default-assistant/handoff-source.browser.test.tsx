import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AssistantHandoffSource } from "./handoff-source";
import { AssistantConversationHistory } from "./conversation-history";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  navigate: vi.fn(),
  supported: true,
  supportsSources: false,
  previousAgent: false,
  client: {} as { readAssistantOriginalHistory?: unknown },
}));
vi.mock("./conversation", () => ({
  useAssistantConversationContext: () => ({
    logicalId: "logical-lead",
    activeAgentId: "new-lead",
    segments: mocks.previousAgent
      ? [{ agentId: "old-gpt", provider: "codex", model: "gpt" }, { agentId: "new-lead" }]
      : [],
  }),
}));
vi.mock("@/voice/call-transcript", () => ({
  CallTranscriptBody: () => <div data-testid="call-history-body" />,
}));
vi.mock("@/data/query", () => ({
  useFetchQuery: () => ({
    data: {
      entries: [
        { seqStart: 1, seqEnd: 1, item: { type: "assistant_message", text: "ordinary timeline" } },
      ],
    },
  }),
}));
function HistoryChrome({ agentId }: { agentId: string }) {
  return (
    <>
      <AssistantConversationHistory serverId="host" agentId={agentId} />
      <AssistantHandoffSource serverId="host" agentId={agentId} />
      <input aria-label="composer draft" defaultValue="unchanged draft" />
    </>
  );
}
function openClock() {
  fireEvent.click(screen.getByTestId("assistant-history-toggle"));
}

vi.mock("@/runtime/host-features", () => ({
  useHostFeature: (_id: string, name: string) =>
    name === "assistantOriginalHistorySources" ? mocks.supportsSources : mocks.supported,
}));
vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => mocks.client,
  getHostRuntimeStore: () => ({
    getClient: () => mocks.client,
    refreshDirectories: vi.fn(),
  }),
  useHostRuntimeIsConnected: () => true,
}));
vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: mocks.navigate }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onPress,
    disabled,
    testID,
  }: {
    children: React.ReactNode;
    onPress: () => void;
    disabled?: boolean;
    testID?: string;
  }) => (
    <button type="button" onClick={onPress} disabled={disabled} data-testid={testID}>
      {children}
    </button>
  ),
}));
vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({
    children,
    onClose,
  }: {
    children: React.ReactNode;
    onClose: () => void;
  }) => (
    <div role="dialog">
      {children}
      <button onClick={onClose}>Close sheet</button>
    </div>
  ),
}));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: (selector: (state: unknown) => unknown) =>
    selector({
      sessions: {
        host: {
          agents: new Map([
            ["new-lead", { labels: { "paseo.handoff.sourceAgentId": "old-gpt" } }],
            ["next-lead", { labels: { "paseo.handoff.sourceAgentId": "different-gpt" } }],
          ]),
        },
      },
    }),
}));

beforeEach(() => {
  vi.stubGlobal("React", React);
  mocks.supported = true;
  mocks.supportsSources = false;
  mocks.previousAgent = false;
  mocks.client = { readAssistantOriginalHistory: mocks.read };
  mocks.read.mockReset();
  mocks.navigate.mockReset();
});
afterEach(cleanup);

test("original history opens inside the clock sheet only after choosing it", async () => {
  const expected = Array.from({ length: 10 }, (_, index) => [
    `synthetic original question ${index + 1}`,
    `synthetic original answer ${index + 1}`,
  ]).flat();
  mocks.read.mockResolvedValue({
    history: {
      state: "ready",
      messages: expected.map((text, index) => ({
        role: index % 2 ? "assistant" : "user",
        text,
        clipped: false,
      })),
      hasMore: false,
    },
  });
  render(<HistoryChrome agentId="new-lead" />);
  expect(screen.queryByTestId("assistant-handoff-source")).toBeNull();
  expect(screen.queryByTestId("assistant-original-history-open")).toBeNull();
  openClock();
  expect(mocks.read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("defaultAssistant.originalHistoryTitle"));
  await waitFor(() => expect(screen.getByText(expected[19]!)).toBeTruthy());
  expect(
    screen
      .getAllByText(/^synthetic original (question|answer) [0-9]+$/)
      .map((row) => row.textContent),
  ).toEqual(expected);
  expect(mocks.read).toHaveBeenCalledExactlyOnceWith("new-lead");
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  fireEvent.click(screen.getByTestId("assistant-history-back"));
  expect(screen.getByTestId("assistant-history-overview")).toBeTruthy();
  fireEvent.click(screen.getByText("Close sheet"));
  expect((screen.getByLabelText("composer draft") as HTMLInputElement).value).toBe(
    "unchanged draft",
  );
  expect(screen.queryByText(expected[19]!)).toBeNull();
});

test("changing leads drops a pending preview without opening the next history", async () => {
  let resolve!: (value: unknown) => void;
  mocks.read.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const page = render(<HistoryChrome agentId="new-lead" />);
  openClock();
  fireEvent.click(screen.getByText("defaultAssistant.originalHistoryTitle"));
  await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(1));
  page.rerender(<HistoryChrome agentId="next-lead" />);
  resolve({
    history: {
      state: "ready",
      messages: [{ role: "assistant", text: "old stale result" }],
      hasMore: false,
    },
  });
  expect(screen.queryByText("old stale result")).toBeNull();
  expect(mocks.read).toHaveBeenCalledExactlyOnceWith("new-lead");
});

test("keeps ordinary source row hidden when the older host cannot serve a preview", () => {
  mocks.supported = false;
  render(<HistoryChrome agentId="new-lead" />);
  openClock();
  expect(screen.queryByText("defaultAssistant.originalHistoryTitle")).toBeNull();
  expect(mocks.read).not.toHaveBeenCalled();
});

test("call history and the ordinary earlier timeline are separate details in the same sheet", () => {
  mocks.previousAgent = true;
  render(<HistoryChrome agentId="new-lead" />);
  openClock();
  expect(screen.queryByTestId("call-history-body")).toBeNull();
  expect(screen.queryByText("ordinary timeline")).toBeNull();
  fireEvent.click(screen.getByText("defaultAssistant.historyCalls"));
  expect(screen.getByTestId("call-history-body")).toBeTruthy();
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  fireEvent.click(screen.getByTestId("assistant-history-back"));
  fireEvent.click(screen.getByTestId("assistant-history-segment-old-gpt"));
  expect(screen.getByText("ordinary timeline")).toBeTruthy();
  expect(screen.queryByTestId("call-history-body")).toBeNull();
  expect(mocks.read).not.toHaveBeenCalled();
});

test("a provider-neutral source is discovered without fetching text and opens using its exact ID", async () => {
  mocks.supportsSources = true;
  mocks.previousAgent = true;
  mocks.read
    .mockResolvedValueOnce({ history: null, error: null, availableSourceAgentIds: ["old-gpt"] })
    .mockResolvedValueOnce({
      history: {
        state: "ready",
        messages: [{ role: "assistant", text: "recorded previous provider text" }],
      },
    });
  render(<HistoryChrome agentId="new-lead" />);
  openClock();
  const row = await screen.findByTestId("assistant-original-history-open");
  expect(mocks.read).toHaveBeenCalledExactlyOnceWith("new-lead", { listOnly: true });
  fireEvent.click(row);
  await screen.findByText("recorded previous provider text");
  expect(mocks.read).toHaveBeenLastCalledWith("new-lead", { sourceAgentId: "old-gpt" });
  expect(mocks.navigate).not.toHaveBeenCalled();
});
