import { useSessionStore } from "@/stores/session-store";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentMetric } from "@getpaseo/protocol/agent-types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { ContextWindowDetails } from "./context-window-details";

const CONTEXT = { percentage: 40, usedTokens: 80_000, maxTokens: 200_000 };

let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function renderDetails(sessionMetrics: AgentMetric[], refreshable = false): void {
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ContextWindowDetails
          serverId="server"
          agentId="agent"
          context={CONTEXT}
          sessionCost="$1.20"
          sessionMetrics={sessionMetrics}
          showTitle
          refreshable={refreshable}
        />
      </QueryClientProvider>,
    ),
  );
}

it("shows what the provider reports about the session", async () => {
  renderDetails([
    { label: "Model", value: "opus" },
    { label: "Requests", value: "12" },
  ]);

  await expect.element(page.getByText("Model")).toBeVisible();
  await expect.element(page.getByText("opus")).toBeVisible();
  await expect.element(page.getByText("Requests")).toBeVisible();
  await expect.element(page.getByText("Session cost $1.20")).toBeVisible();
});

it("leaves the cost to the provider when it reports one", async () => {
  renderDetails([{ label: "Cost", value: "$1.25" }]);

  await expect.element(page.getByText("$1.25")).toBeVisible();
  expect(page.getByText("Session cost $1.20").elements()).toHaveLength(0);
});

it("shows the live compaction limit without editing controls on the usage card", async () => {
  const previous = useSessionStore.getState().sessions;
  const save = vi.fn(async () => ({}));
  const set = (value?: number) =>
    useSessionStore.setState({
      sessions: {
        server: {
          serverInfo: { features: { entityMetadata: true } },
          client: { isConnected: true, setAgentMetadata: save },
          agents: new Map([
            [
              "agent",
              { id: "agent", provider: "codex", metadata: { "neko.compactionThreshold": value } },
            ],
          ]),
        },
      } as unknown as typeof previous,
    });
  try {
    set();
    renderDetails([], true);
    expect(page.getByRole("button", { name: "50%" }).elements()).toHaveLength(0);
    await expect.element(page.getByText("Last reported · 40% used")).toBeVisible();
    await expect.element(page.getByText("Auto-compact · 90% (≈180k)")).toBeVisible();
    act(() => set(50));
    await expect.element(page.getByText("Auto-compact · 50% (≈100k)")).toBeVisible();
    expect(page.getByRole("button", { name: "Default" }).elements()).toHaveLength(0);
    expect(save).not.toHaveBeenCalled();
  } finally {
    act(() => useSessionStore.setState({ sessions: previous }));
  }
});

it("keeps token and cache rows together before extra provider fields and preserves zero", async () => {
  renderDetails([
    { label: "Cost", value: "$0.50" },
    { label: "Cache (last reply)", value: "0%" },
    { label: "Tokens", value: "200 ↑ · 30 ↓" },
  ]);
  await expect.element(page.getByText("0%", { exact: true })).toBeVisible();
  const tokens = page.getByText("Tokens", { exact: true }).element();
  const cache = page.getByText("Cache (last reply)").element();
  expect(tokens.getBoundingClientRect().top).toBeLessThan(cache.getBoundingClientRect().top);
  expect(cache.getBoundingClientRect().top).toBeLessThan(
    page.getByText("Cost", { exact: true }).element().getBoundingClientRect().top,
  );
});
