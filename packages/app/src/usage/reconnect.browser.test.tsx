import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { UsageCard } from "./card";
import { UsageBody } from "./usage-section";
import type { UsageDisplay } from "./display";
import type { UsageReportEntry, UsageView } from "./types";

const state = vi.hoisted(() => ({
  refresh: vi.fn(),
  refreshAfterLogin: vi.fn().mockResolvedValue(undefined),
  login: vi.fn().mockResolvedValue(undefined),
  isLocal: true,
  hasAuth: true,
  refreshState: "idle" as "idle" | "pending",
}));
// Keep real tooltip and React Native text validation; only omit animation timing.
vi.mock("@/components/ui/floating", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/components/ui/floating")>();
  const { View } = await import("react-native");
  return {
    ...original,
    FloatingSurface: React.forwardRef<
      React.ComponentRef<typeof View>,
      React.ComponentProps<typeof original.FloatingSurface>
    >(function StaticFloatingSurface({ entering, exiting, frameStyle, style, ...props }, ref) {
      void entering;
      void exiting;
      return (
        <View
          {...(props as React.ComponentProps<typeof View>)}
          ref={ref}
          style={[frameStyle, style]}
        />
      );
    }),
  };
});
vi.mock("@/hooks/use-is-local-daemon", () => ({
  useLocalDaemonServerId: () => "host",
  useLocalDaemonServerIdState: () => ({ serverId: "host" }),
  useIsLocalDaemon: () => state.isLocal,
}));
vi.mock("@/desktop/electron/host", () => ({
  getElectronHost: () => (state.hasAuth ? { usageAuth: { start: state.login } } : null),
}));
vi.mock("./source-icon", () => ({ UsageSourceIcon: () => null }));
vi.mock("./setting", () => ({ useUsageSetting: () => ({ enabled: true }) }));
vi.mock("./list", () => ({
  UsageList: ({ reports }: { reports: UsageReportEntry[] }) => (
    <>
      {reports.map((report) => (
        <UsageCard
          key={report.id}
          serverId="host"
          entry={report}
          display={display}
          pinnable={false}
          refreshable
        />
      ))}
    </>
  ),
}));
vi.mock("./queries", () => ({ useReportRefresh: () => state }));
vi.mock("./controls", () => ({ UsageControls: () => null }));
const entry: UsageReportEntry = {
  id: "cursor:test",
  account: {},
  fetchedAt: "2026-01-01T00:00:00.000Z",
  sourceId: "cursor",
  sourceLabel: "Cursor",
  report: { status: "unavailable", problem: { kind: "rejected", status: 401 } },
};
const display = {} as UsageDisplay;
const cachedView: UsageView = {
  kind: "ready",
  reports: [entry],
  isRefreshing: false,
  error: "Connection lost",
};
let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  vi.stubGlobal("React", React);
  state.isLocal = true;
  state.hasAuth = true;
  entry.id = "cursor:test";
  entry.report = { status: "unavailable", problem: { kind: "rejected", status: 401 } };
  entry.sourceId = "cursor";
  state.refresh.mockClear();
  state.refreshAfterLogin.mockClear();
  state.login.mockReset().mockResolvedValue(undefined);
  state.refreshState = "idle";
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
function render() {
  act(() =>
    root.render(
      <UsageCard
        serverId="host"
        entry={entry}
        display={display}
        pinnable={false}
        refreshable={true}
      />,
    ),
  );
}
it("starts sign-in, not a refresh of rejected credentials", async () => {
  render();
  const button = container.querySelector<HTMLElement>('[data-testid="usage-reconnect"]')!;
  expect(button).not.toBeNull();
  const refreshButton = container.querySelector('[data-testid="usage-refresh"]')!;
  expect(
    refreshButton.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(container.textContent).toContain("Complete the browser login");
  await act(async () => button.click());
  expect(state.login).toHaveBeenCalledWith("cursor");
  expect(state.refreshAfterLogin).toHaveBeenCalledOnce();
  expect(state.refresh).not.toHaveBeenCalled();
});

it("renders the reconnect guidance tooltip as Text without raw text node warnings", async () => {
  await i18n.changeLanguage("ko");
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    render();
    const button = container.querySelector<HTMLElement>('[data-testid="usage-reconnect"]')!;
    act(() => {
      button.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      button.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    });
    await vi.waitFor(() => {
      const hint = i18n.t("providerUsage.reconnectHint");
      expect(document.body.textContent?.split(hint).length).toBeGreaterThan(2);
    });
    expect(errors.mock.calls.flat().join(" ")).not.toContain("Unexpected text node");
    await act(async () => button.click());
    expect(state.login).toHaveBeenCalledWith("cursor");
    expect(state.refreshAfterLogin).toHaveBeenCalledOnce();
    expect(state.refresh).not.toHaveBeenCalled();
    act(() => {
      button.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      button.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    errors.mockRestore();
  }
});

it("waits for authentication, disables duplicate clicks and shows cancellation failures", async () => {
  let fail!: (reason: Error) => void;
  state.login.mockImplementation(
    () =>
      new Promise<void>((_resolve, reject) => {
        fail = reject;
      }),
  );
  render();
  const button = container.querySelector<HTMLElement>('[data-testid="usage-reconnect"]')!;
  act(() => button.click());
  expect(state.refresh).not.toHaveBeenCalled();
  act(() => button.click());
  expect(state.login).toHaveBeenCalledOnce();
  await act(async () => fail(new Error("cancelled")));
  expect(container.querySelector('[data-testid="usage-auth-error"]')).not.toBeNull();
  expect(state.refresh).not.toHaveBeenCalled();
});

it.each(["claude", "codex", "grok"])(
  "starts %s login then rediscovers accounts",
  async (source) => {
    entry.sourceId = source;
    render();
    await act(async () =>
      container.querySelector<HTMLElement>('[data-testid="usage-reconnect"]')!.click(),
    );
    expect(state.login).toHaveBeenCalledWith(source);
    expect(state.refreshAfterLogin).toHaveBeenCalledOnce();
  },
);
it("never starts a local login for a remote host", async () => {
  state.isLocal = false;
  render();
  await act(async () =>
    container.querySelector<HTMLElement>('[data-testid="usage-reconnect"]')!.click(),
  );
  expect(state.login).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Sign in on that host");
});

it.each([
  { status: "available", windows: [] },
  { status: "error", error: "Network request failed" },
  { status: "unavailable", problem: { kind: "expired", expiresAt: "2026-01-01T00:00:00.000Z" } },
] satisfies UsageReportEntry["report"][])(
  "offers reconnect independently of report status: $status",
  async (report) => {
    entry.report = report;
    render();
    const button = container.querySelector<HTMLElement>('[data-testid="usage-reconnect"]')!;
    expect(button).not.toBeNull();
    if (report.status === "error") {
      expect(container.textContent).toContain("Network request failed");
      expect(container.textContent).not.toContain("Login expired");
      expect(container.textContent).not.toContain("Login rejected");
    }
    await act(async () => button.click());
    expect(state.login).toHaveBeenCalledWith("cursor");
    expect(state.refreshAfterLogin).toHaveBeenCalledOnce();
  },
);

it("reconnects a source card without an account, then rediscovers instead of refreshing its reserved ID", async () => {
  entry.id = "cursor:$source";
  entry.report = { status: "error", error: "No usage accounts discovered for this source." };
  render();
  await act(async () =>
    container.querySelector<HTMLElement>('[data-testid="usage-reconnect"]')!.click(),
  );
  expect(state.login).toHaveBeenCalledWith("cursor");
  expect(state.refreshAfterLogin).toHaveBeenCalledOnce();
  expect(state.refresh).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Login expired");
});

it.each(["unsupported source", "browser host"])("provides manual guidance for %s", async (kind) => {
  if (kind === "unsupported source") entry.sourceId = "custom-source";
  else state.hasAuth = false;
  render();
  const button = container.querySelector<HTMLElement>('[data-testid="usage-reconnect"]')!;
  await act(async () => button.click());
  expect(state.login).not.toHaveBeenCalled();
  expect(state.refreshAfterLogin).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Sign in on that host");
});

it("keeps cached cards actionable beside the failed-list warning and retry", async () => {
  act(() =>
    root.render(
      <UsageBody serverId="host" display={display} onRefresh={state.refresh} view={cachedView} />,
    ),
  );
  expect(container.textContent).toContain("Showing previously loaded usage");
  expect(container.textContent).toContain("Connection lost");
  expect(container.textContent).toContain("Try again");
  const reconnect = container.querySelector<HTMLElement>('[data-testid="usage-reconnect"]')!;
  expect(reconnect).not.toBeNull();
  await act(async () => reconnect.click());
  expect(state.login).toHaveBeenCalledWith("cursor");
});
