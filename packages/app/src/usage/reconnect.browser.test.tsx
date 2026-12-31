import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { UsageCard } from "./card";

import type { UsageDisplay } from "./display";
import type { UsageReportEntry } from "./types";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
const terminal = vi.hoisted(() => ({
  refresh: vi.fn(async () => {}),
  fetchWorkspaces: vi.fn(),
  createTerminal: vi.fn(),
  killTerminal: vi.fn(),
  exit: vi.fn() as () => void,
}));
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
vi.mock("@/hooks/use-providers-snapshot", () => ({
  useProvidersSnapshot: () => ({ refresh: terminal.refresh }),
}));
const snapshot = { client: terminal };
const store = {
  subscribe: () => () => {},
  getSnapshot: (id: string) => (id === "host" ? snapshot : null),
} as unknown as HostRuntimeStore;
vi.mock("@/components/terminal-pane", () => ({
  TerminalPane: ({ onTerminalExit }: { onTerminalExit: () => void }) => {
    terminal.exit = onTerminalExit;
    return null;
  },
}));
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
vi.mock("@/components/adaptive-modal-sheet", { spy: true });
const state = { login: vi.fn(), isLocal: true };
let client: QueryClient;
const entry: UsageReportEntry = {
  id: "cursor:test",
  account: {},
  fetchedAt: "2026-01-01T00:00:00.000Z",
  sourceId: "cursor",
  sourceLabel: "Cursor",
  report: { status: "unavailable", problem: { kind: "rejected", status: 401 } },
};
const display = {} as UsageDisplay;
let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  vi.stubGlobal("React", React);
  state.isLocal = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("paseoDesktop", { usageAuth: { start: state.login } });
  client = new QueryClient();
  vi.spyOn(client, "fetchQuery").mockResolvedValue([]);
  entry.id = "cursor:test";
  entry.sourceLabel = "Cursor";
  delete entry.loginErrors;
  entry.report = { status: "unavailable", problem: { kind: "rejected", status: 401 } };
  entry.sourceId = "cursor";

  state.login.mockReset().mockResolvedValue(undefined);

  await i18n.changeLanguage("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  vi.unstubAllGlobals();
});
function render(report = entry) {
  client.setQueryData(["desktop-daemon-server-id"], { serverId: state.isLocal ? "host" : "other" });
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <HostRuntimeStoreProvider store={store}>
          <UsageCard
            serverId="host"
            entry={report}
            display={display}
            pinnable={false}
            refreshable={true}
          />
        </HostRuntimeStoreProvider>
      </QueryClientProvider>,
    ),
  );
}

function button() {
  return container.querySelector<HTMLElement>('[data-testid="usage-reconnect"]');
}
it("offers Claude sign-in alongside refresh for an expired host login", async () => {
  await i18n.changeLanguage("ko");
  entry.sourceId = "claude";
  entry.sourceLabel = "Claude";
  entry.report = {
    status: "unavailable",
    problem: { kind: "expired", expiresAt: "2026-01-01T00:00:00Z", refreshedBy: "claude" },
  };
  render();
  expect(container.querySelector('[data-testid="usage-refresh"]')).not.toBeNull();
  expect(button()).not.toBeNull();
  expect(state.login).not.toHaveBeenCalled();
  await act(async () => button()!.click());
  expect(state.login).toHaveBeenCalledWith("claude");
  expect(client.fetchQuery).toHaveBeenCalledOnce();
});
it("never starts local login for a remote host", async () => {
  state.isLocal = false;
  render();
  await act(async () => button()!.click());
  expect(state.login).not.toHaveBeenCalled();
  expect(container.textContent).toContain(i18n.t("providerUsage.reconnectManual"));
});
it("keeps sign-in failures separate from refresh", async () => {
  state.login.mockRejectedValueOnce(new Error("cancelled"));
  render();
  await act(async () => button()!.click());
  expect(client.fetchQuery).not.toHaveBeenCalled();
  expect(container.textContent).toContain(i18n.t("providerUsage.reconnectFailed"));
});
it("checks nested login failures without prompting for a network failure", () => {
  const rejected = { status: "unavailable", problem: { kind: "rejected", status: 401 } } as const;
  entry.report = { status: "error", error: "offline" };
  render();
  expect(button()).toBeNull();
  entry.loginErrors = [{ harness: "Cursor", report: rejected }];
  render({ ...entry });
  expect(button()).not.toBeNull();
});

it("keeps the plug for empty Go status without claiming login rejection", async () => {
  await i18n.changeLanguage("ko");
  entry.sourceId = "opencode-go";
  entry.sourceLabel = "OpenCode Go";
  entry.report = {
    status: "unavailable",
    problem: { kind: "no_quota", detail: "OpenCode Go usage is unavailable for this workspace" },
  };
  render();
  expect(button()).not.toBeNull();
  expect(container.textContent).toContain("Go 사용량을 확인할 수 없어요");
  expect(container.textContent).not.toContain("로그인이 거부");
});

it.each([
  ["opencode-go", "OpenCode Console", "opencode", "device"],
  ["openrouter", "OpenRouter", "openrouter", "key"],
])(
  "opens %s on the displayed host and refreshes on exit",
  async (target, title, integration, method) => {
    terminal.createTerminal.mockClear();
    terminal.refresh.mockClear();
    await i18n.changeLanguage("ko");
    state.isLocal = false;
    entry.sourceId = "opencode-go";
    entry.sourceLabel = "OpenCode Go";
    vi.mocked(AdaptiveModalSheet).mockImplementation(({ children }) => <div>{children}</div>);
    terminal.fetchWorkspaces.mockResolvedValue({
      entries: [{ id: "target", workspaceDirectory: "/project" }],
    });
    terminal.createTerminal.mockResolvedValue({ terminal: { id: "go", cwd: "/" } });
    terminal.killTerminal.mockResolvedValue(undefined);
    render();
    expect(container.querySelector('[data-testid="usage-refresh"]')).not.toBeNull();
    expect(button()).not.toBeNull();
    expect(terminal.createTerminal).not.toHaveBeenCalled();
    await act(async () => button()!.click());
    expect(state.login).not.toHaveBeenCalled();
    expect(terminal.createTerminal).not.toHaveBeenCalled();
    const choice = container.querySelector<HTMLElement>('[data-testid="connect-' + target + '"]');
    await act(async () => choice!.click());
    expect(terminal.createTerminal).toHaveBeenCalledExactlyOnceWith("/", title, undefined, {
      workspaceId: "target",
      command: "opencode",
      args: ["auth", "login", integration, "--method", method],
    });
    expect(client.fetchQuery).not.toHaveBeenCalled();
    await act(async () => {
      terminal.exit();
    });
    expect(client.fetchQuery).toHaveBeenCalledOnce();
    expect(terminal.refresh).toHaveBeenCalledExactlyOnceWith(["opencode"]);
    expect(terminal.killTerminal).not.toHaveBeenCalled();
  },
);

it.each(["claude", "codex", "cursor", "grok"])(
  "rediscovers missing %s accounts via refresh or explicit sign-in",
  async (source) => {
    await i18n.changeLanguage("ko");
    entry.id = source + ":$source";
    entry.sourceId = source;
    entry.sourceLabel = source;
    entry.report = { status: "error", error: "No usage accounts discovered for this source." };
    render();
    expect(container.textContent).toContain("사용량을 조회할 계정을");
    expect(button()).not.toBeNull();
    await act(async () =>
      container.querySelector<HTMLElement>('[data-testid="usage-refresh"]')!.click(),
    );
    await vi.waitFor(() => expect(client.fetchQuery).toHaveBeenCalledOnce());
    expect(state.login).not.toHaveBeenCalled();
    await act(async () => button()!.click());
    expect(state.login).toHaveBeenCalledWith(source);
    expect(client.fetchQuery).toHaveBeenCalledTimes(2);
  },
);
