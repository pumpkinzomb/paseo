import React, { type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LeadCreationSheet } from "./lead-creation-sheet";

const mocks = vi.hoisted(() => ({
  ensure: vi.fn(),
  navigate: vi.fn(),
  onClose: vi.fn(),
  acceptSnapshot: vi.fn(),
}));

vi.mock("@/runtime/host-runtime", () => {
  const client = { ensureDefaultAssistant: mocks.ensure };
  return {
    useHostRuntimeClient: () => client,
    useHostRuntimeIsConnected: () => true,
    getHostRuntimeStore: () => ({
      getClient: () => client,
      tryAcceptAgentSnapshot: mocks.acceptSnapshot,
    }),
  };
});
vi.mock("@/runtime/host-features", () => ({ useHostFeature: () => true }));
vi.mock("@/hooks/use-providers-snapshot", () => ({
  useProvidersSnapshot: () => ({
    entries: [
      {
        provider: "codex",
        enabled: true,
        status: "ready",
        models: [{ id: "sol", label: "Sol", thinkingOptions: [{ id: "high", label: "High" }] }],
      },
      {
        provider: "cursor",
        enabled: true,
        status: "ready",
        models: [{ id: "sol", label: "Sol", thinkingOptions: [{ id: "medium", label: "Medium" }] }],
      },
    ],
  }),
}));
vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: mocks.navigate }));
vi.mock("./conversation", () => ({ cacheAssistantConversation: vi.fn() }));
vi.mock("./conversation-navigation", () => ({ navigateAssistantConversation: vi.fn() }));
vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({ children }: { children: ReactNode }) => <section>{children}</section>,
}));
vi.mock("@/components/ui/search-field", () => ({ SearchField: () => <input /> }));
vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    testID,
    disabled,
    onPress,
  }: {
    children: ReactNode;
    testID?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button type="button" data-testid={testID} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "lead-request" }));

beforeEach(() => {
  vi.stubGlobal("React", React);
  mocks.ensure.mockReset().mockResolvedValue({
    agent: {
      id: "lead",
      workspaceId: "project",
      status: "idle",
      provider: "cursor",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      labels: { "paseo.role": "assistant" },
    },
    workspace: { id: "project" },
  });
  mocks.navigate.mockReset();
  mocks.onClose.mockReset();
  mocks.acceptSnapshot.mockReset();
});
afterEach(cleanup);

const TARGET = {
  serverId: "mini",
  hostLabel: "Mac mini",
  workspaceId: "project",
  workspaceLabel: "Project",
};

describe("lead creation sheet", () => {
  it("creates only after confirmation and resets effort when the provider changes", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <LeadCreationSheet target={TARGET} onClose={mocks.onClose} />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Mac mini · Project")).toBeTruthy();
    expect(mocks.ensure).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("lead-creation-model-codex-sol"));
    fireEvent.click(screen.getByTestId("lead-creation-effort-high"));
    fireEvent.click(screen.getByTestId("lead-creation-model-cursor-sol"));
    expect(screen.queryByTestId("lead-creation-effort-high")).toBeNull();
    expect(mocks.ensure).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("lead-creation-confirm"));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledOnce());
    expect(mocks.ensure).toHaveBeenCalledExactlyOnceWith({
      newSession: true,
      requestId: "lead-request",
      provider: "cursor",
      model: "sol",
      workspaceId: "project",
    });
    expect(mocks.acceptSnapshot).toHaveBeenCalledExactlyOnceWith(
      "mini",
      expect.objectContaining({
        id: "lead",
        workspaceId: "project",
        status: "idle",
        lastUserMessageAt: null,
        labels: { "paseo.role": "assistant" },
      }),
    );
    expect(mocks.acceptSnapshot.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.navigate.mock.invocationCallOrder[0]!,
    );
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({
      serverId: "mini",
      agentId: "lead",
      workspaceId: "project",
      pin: true,
    });
  });
  it("starts from the selected row using the current reasoning and guards against duplicate submits", async () => {
    mocks.ensure.mockImplementationOnce(() => new Promise(() => {}));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <LeadCreationSheet target={TARGET} onClose={mocks.onClose} />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("lead-creation-start-now")).toBeNull();
    fireEvent.click(screen.getByTestId("lead-creation-model-cursor-sol"));
    const cursorAction = screen.getByTestId("lead-creation-start-now");
    fireEvent.click(screen.getByTestId("lead-creation-model-codex-sol"));
    const codexAction = screen.getByTestId("lead-creation-start-now");
    expect(codexAction).not.toBe(cursorAction);
    fireEvent.click(screen.getByTestId("lead-creation-effort-high"));
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(screen.getByTestId("lead-creation-confirm")).toBeTruthy();

    fireEvent.click(codexAction);
    fireEvent.click(screen.getByTestId("lead-creation-confirm"));
    await waitFor(() => expect(mocks.ensure).toHaveBeenCalledOnce());
    expect(mocks.ensure).toHaveBeenCalledWith({
      newSession: true,
      requestId: "lead-request",
      provider: "codex",
      model: "sol",
      thinkingOptionId: "high",
      workspaceId: "project",
    });
  });
});
