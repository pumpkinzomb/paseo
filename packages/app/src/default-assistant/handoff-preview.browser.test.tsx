import React, { type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AssistantHandoffPreview } from "./handoff-preview";

const mocks = vi.hoisted(() => ({
  fetchTimeline: vi.fn(),
  createLead: vi.fn(),
  loadConversation: vi.fn(),
  cacheConversation: vi.fn(),
  navigate: vi.fn(),
  replaceDraftText: vi.fn(),
  getDraftInput: vi.fn(),
}));
vi.mock("expo-router", () => ({ useFocusEffect: () => undefined }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "d4218ab4-2f66-4714-9251-466d09e61fd2" }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => ({
    fetchAgentTimeline: mocks.fetchTimeline,
    ensureDefaultAssistant: mocks.createLead,
    getDefaultAssistantConversation: mocks.loadConversation,
  }),
}));
vi.mock("@/runtime/host-features", () => ({ useHostFeature: () => true }));
vi.mock("@/composer/provider-switch/store", () => ({
  captureStagedProviderSwitch: () => null,
  isStagedProviderSwitchInFlight: () => false,
}));
vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onPress,
    disabled,
    testID,
  }: {
    children: ReactNode;
    onPress: () => void;
    disabled?: boolean;
    testID?: string;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress} data-testid={testID}>
      {children}
    </button>
  ),
}));
vi.mock("@/components/settings-textarea", () => ({
  SettingsTextArea: ({
    value,
    onChangeText,
    testID,
  }: {
    value: string;
    onChangeText: (value: string) => void;
    testID: string;
  }) => {
    const change = React.useCallback(
      (e: React.ChangeEvent<HTMLTextAreaElement>) => onChangeText(e.target.value),
      [onChangeText],
    );
    return <textarea data-testid={testID} value={value} onChange={change} />;
  },
}));
vi.mock("@/stores/draft-store", () => ({
  useDraftStore: {
    getState: () => ({
      getDraftInput: mocks.getDraftInput,
      replaceDraftText: mocks.replaceDraftText,
    }),
  },
}));
vi.mock("./conversation", () => ({
  ASSISTANT_CONVERSATION_QUERY_ROOT: "assistant-conversation",
  cacheAssistantConversation: mocks.cacheConversation,
}));
vi.mock("./conversation-navigation", () => ({ navigateAssistantConversation: mocks.navigate }));
vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: mocks.navigate }));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.fetchTimeline.mockResolvedValue({ error: 'Claude account profile "work" has expired.' });
  mocks.loadConversation.mockResolvedValue({ conversation: null });
  mocks.createLead.mockResolvedValue({ agent: { id: "new-lead" }, workspace: { id: "new-room" } });
});
afterEach(cleanup);

const selection = { provider: "codex", model: "gpt-target" } as const;

function showPreview(purpose?: "isolation") {
  const onClose = vi.fn();
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <AssistantHandoffPreview
        serverId="mini"
        sourceAgentId="old-claude-lead"
        selection={selection}
        onClose={onClose}
        purpose={purpose}
      />
    </QueryClientProvider>,
  );
}

it("requires an explicit summary after expired Claude history, then stages it without sending", async () => {
  showPreview();
  await screen.findByText('Claude account profile "work" has expired.');
  expect(mocks.createLead).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("assistant-handoff-separate"));
  const editor = screen.getByTestId("assistant-handoff-text");
  expect(editor).toHaveProperty("value", "");
  const confirm = screen.getByTestId("assistant-handoff-confirm");
  expect(confirm).toHaveProperty("disabled", true);
  fireEvent.change(editor, { target: { value: "  My reviewed next step.  " } });
  expect(mocks.createLead).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(mocks.navigate).toHaveBeenCalledWith({
      serverId: "mini",
      agentId: "new-lead",
      workspaceId: "new-room",
      pin: true,
    }),
  );
  expect(mocks.createLead).toHaveBeenCalledExactlyOnceWith({
    newSession: true,
    requestId: "d4218ab4-2f66-4714-9251-466d09e61fd2",
    provider: "codex",
    model: "gpt-target",
  });
  expect(mocks.replaceDraftText).toHaveBeenCalledExactlyOnceWith({
    draftKey: expect.stringContaining("new-lead"),
    text: "My reviewed next step.",
  });
});

it("keeps the ordinary verified history preview when available", async () => {
  mocks.fetchTimeline.mockResolvedValue({
    agent: { updatedAt: "2026-12-11T00:00:00.000Z" },
    entries: [],
  });
  showPreview();
  await screen.findByTestId("assistant-handoff-text");
  expect(screen.queryByTestId("assistant-handoff-separate")).toBeNull();
});

it("does not offer an unrelated new-Lead fallback for runtime isolation", async () => {
  showPreview("isolation");
  await screen.findByText('Claude account profile "work" has expired.');
  expect(screen.queryByTestId("assistant-handoff-separate")).toBeNull();
});
