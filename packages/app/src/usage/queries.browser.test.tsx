import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { useReportRefresh } from "./queries";
import type { UsageReportEntry } from "./types";

const state = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeConnectionStatuses: () => new Map(),
  useHostRuntimeIsConnected: () => true,
  useHosts: () => [],
  getHostRuntimeStore: () => ({ getClient: () => ({ listUsageReports: state.list }) }),
}));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: (selector: (state: { sessions: object }) => unknown) =>
    selector({ sessions: {} }),
}));
vi.mock("./setting", () => ({ useUsageSetting: () => ({ enabled: true }) }));

const recovery: UsageReportEntry = {
  id: "cursor:$source",
  sourceId: "cursor",
  sourceLabel: "Cursor",
  account: {},
  fetchedAt: "2026-01-01T00:00:00.000Z",
  report: { status: "error", error: "No usage accounts discovered for this source." },
};
const authenticated: UsageReportEntry = {
  ...recovery,
  id: "cursor:real",
  account: { label: "Real account" },
  report: { status: "available", windows: [] },
};

it.each(["login", "manual refresh", "still missing"])(
  "rediscovers source accounts after %s",
  async (action) => {
    vi.stubGlobal("React", React);
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const key = ["usage", "host", "reports"];
    queryClient.setQueryData(key, [recovery]);
    const reports = action === "still missing" ? [recovery] : [authenticated];
    state.list.mockReset().mockImplementation(async (_options, onReport) => {
      for (const report of reports) onReport?.(report);
      return { reports };
    });
    let hook!: ReturnType<typeof useReportRefresh>;
    function Harness() {
      hook = useReportRefresh("host", recovery.id);
      return null;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <Harness />
          </QueryClientProvider>,
        ),
      );
      await act(async () => {
        if (action === "login") await hook.refreshAfterLogin();
        else hook.refresh();
      });
      await vi.waitFor(() => expect(queryClient.getQueryData(key)).toEqual(reports));
      await vi.waitFor(() => expect(hook.refreshState).toBe("idle"));
      expect(state.list).toHaveBeenCalledOnce();
      expect(state.list.mock.calls[0][0]).toEqual({ agentId: undefined, forceRefresh: true });
      // A failed rediscovery still leaves a source card, rather than deleting it as an old account.
      expect(queryClient.getQueryData(key)).toEqual(reports);
    } finally {
      act(() => root.unmount());
      queryClient.clear();
      container.remove();
      vi.unstubAllGlobals();
    }
  },
);
