import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { UsageCard } from "./card";

import type { UsageDisplay } from "./display";
import type { UsageReportEntry } from "./types";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
        <UsageCard
          serverId="host"
          entry={report}
          display={display}
          pinnable={false}
          refreshable={true}
        />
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
