/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ComposerEditingSession } from "@/composer/editing-session";
import { AgentCommandsProvider, useAgentCommandHints, useAutocompleteCommands } from "./index";
import { agentCommandsQueryRoot } from "./cache";

const mocks = vi.hoisted(() => {
  const commands = [{ name: "compact", description: "Compact context", argumentHint: "" }];
  const listCommands = vi.fn(async () => ({ error: null, commands }));
  return { commands, listCommands, active: true, connected: true, client: { listCommands } };
});
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => mocks.client,
  useHostRuntimeIsConnected: () => mocks.connected,
}));
vi.mock("@/components/retained-panel", () => ({ useRetainedPanelActive: () => mocks.active }));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: (select: (state: unknown) => unknown) => select({ sessions: {} }),
}));

it("restores an open panel without listing commands and loads them on menu demand", async () => {
  mocks.listCommands.mockClear();
  const client = new QueryClient();
  const insertCommand = vi.fn();
  const editingSession = { insertCommand } as unknown as ComposerEditingSession;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <AgentCommandsProvider
        enabled
        provider="claude"
        serverId="host"
        agentId="lead"
        editingSession={editingSession}
      >
        {children}
      </AgentCommandsProvider>
    </QueryClientProvider>
  );
  const { result, rerender, unmount } = renderHook(
    ({ menuOpen }) => ({
      hints: useAgentCommandHints(),
      menu: useAutocompleteCommands({ serverId: "host", agentId: "lead", enabled: menuOpen }),
    }),
    { initialProps: { menuOpen: false }, wrapper },
  );
  try {
    expect(mocks.listCommands).not.toHaveBeenCalled();

    // Reconnecting and invalidating the catalogue do not warm a closed menu.
    mocks.connected = false;
    rerender({ menuOpen: false });
    mocks.connected = true;
    rerender({ menuOpen: false });
    await act(() => client.invalidateQueries({ queryKey: agentCommandsQueryRoot("host") }));
    expect(mocks.listCommands).not.toHaveBeenCalled();

    rerender({ menuOpen: true });
    await waitFor(() => {
      expect(result.current.menu.commands).toEqual(mocks.commands);
      expect(result.current.hints?.names.has("compact")).toBe(true);
    });
    expect(mocks.listCommands).toHaveBeenCalledExactlyOnceWith({
      agentId: "lead",
      draftConfig: undefined,
    });

    rerender({ menuOpen: false });
    await act(() => client.invalidateQueries({ queryKey: agentCommandsQueryRoot("host") }));
    expect(mocks.listCommands).toHaveBeenCalledTimes(1);
    act(() => result.current.hints?.insert("/compact"));
    expect(insertCommand).toHaveBeenCalledExactlyOnceWith("/compact");
  } finally {
    unmount();
    client.clear();
  }
});

it("keeps eager command links on other providers without refetching when the menu opens", async () => {
  mocks.listCommands.mockClear();
  const client = new QueryClient();
  const editingSession = { insertCommand: vi.fn() } as unknown as ComposerEditingSession;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <AgentCommandsProvider
        enabled
        provider="codex"
        serverId="host"
        agentId="lead"
        editingSession={editingSession}
      >
        {children}
      </AgentCommandsProvider>
    </QueryClientProvider>
  );
  const { result, rerender, unmount } = renderHook(
    ({ menuOpen }) => ({
      hints: useAgentCommandHints(),
      menu: useAutocompleteCommands({ serverId: "host", agentId: "lead", enabled: menuOpen }),
    }),
    { initialProps: { menuOpen: false }, wrapper },
  );
  try {
    await waitFor(() => expect(result.current.hints?.names.has("compact")).toBe(true));
    rerender({ menuOpen: true });
    expect(result.current.menu.commands).toEqual(mocks.commands);
    expect(mocks.listCommands).toHaveBeenCalledTimes(1);
  } finally {
    unmount();
    client.clear();
  }
});
