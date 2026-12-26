import type { AssistantTurnForkHandler } from "./turn-footer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@/contexts/toast-context";
import { createUserMessageExpansion } from "@/components/user-message/expansion";
import { UserMessageExpansionContext } from "@/components/user-message/expansion-context";
import { UserMessage } from "@/components/message";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import { createRegistriesRoot } from "@/core-actions/testing";
import { PortalProvider } from "@gorhom/portal";
import type { AgentMetric } from "@getpaseo/protocol/agent-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { i18n } from "@/i18n/i18next";
import type { TurnTiming } from "@/timeline/turn-time";
import type { StreamItem } from "@/types/stream";
import { createNativeStreamStrategy } from "./strategy-native";
import { CompletedTurnFooterRow, TurnFooter } from "./turn-footer";
import { LatestAssistantAnswerActions } from "./latest-assistant-answer-actions";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// A Sunday, so a turn that ended on Friday shows a weekday timestamp.
const NOW = new Date(2026, 10, 8, 5, 0);
const FRIDAY_NIGHT = new Date(2026, 10, 6, 23, 11);

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  host = document.createElement("div");
  host.style.width = "880px";
  document.body.appendChild(host);
  root = createRegistriesRoot(host);
});

afterEach(async () => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  await i18n.changeLanguage("en");
  vi.unstubAllGlobals();
});

const capabilities = { supportsRewindConversation: true } as React.ComponentProps<
  typeof UserMessage
>["capabilities"];

it("keeps prompt actions inside the footer on hover", async () => {
  const expansion = createUserMessageExpansion();
  const onBranch = vi.fn(async () => {});
  const client = new QueryClient();
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <UserMessageExpansionContext.Provider value={expansion}>
            <UserMessage
              itemId="prompt"
              messageId="confirmed"
              capabilities={capabilities}
              message="Test prompt"
              timestamp={NOW.getTime()}
              onBranch={onBranch}
            />
          </UserMessageExpansionContext.Provider>
        </ToastProvider>
      </QueryClientProvider>,
    ),
  );
  await page.getByText("Test prompt").hover();
  expect(host.querySelector('[data-testid="rewind-menu-trigger"]')).not.toBeNull();
  for (const name of ["rewind", "edit"]) {
    const id = "user-message-branch-" + name;
    const button = host.querySelector('[data-testid="' + id + '"]')!;
    const before = button.getBoundingClientRect();
    await page.getByTestId(id).hover();
    const after = button.getBoundingClientRect();
    expect(getComputedStyle(button).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(after.width).toBe(before.width);
    expect(after.height).toBe(before.height);
    expect(after.height).toBeLessThanOrEqual(24);
    expect(after.width).toBeLessThanOrEqual(24);
  }
  client.clear();
});

it("keeps rewind visible during a turn, warns before selection and locks stale history", async () => {
  const client = new QueryClient();
  const expansion = createUserMessageExpansion();
  const render = async (state: "running" | "syncing" | "previous" | "ready") => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <PortalProvider>
            <ToastProvider>
              <UserMessageExpansionContext.Provider value={expansion}>
                <UserMessage
                  itemId="active-prompt"
                  messageId="confirmed"
                  capabilities={capabilities}
                  rewindState={state}
                  message="Active prompt"
                  timestamp={NOW.getTime()}
                />
              </UserMessageExpansionContext.Provider>
            </ToastProvider>
            <FloatingPanelPortalHost />
          </PortalProvider>
        </QueryClientProvider>,
      ),
    );
  };
  await render("running");
  await page.getByText("Active prompt").hover();
  const trigger = page.getByTestId("rewind-menu-trigger");
  await trigger.click();
  await expect.element(page.getByText(i18n.t("rewind.availability.running"))).toBeVisible();
  await render("syncing");
  await expect.element(trigger).toHaveAttribute("aria-disabled", "true");
  await render("previous");
  await expect
    .element(trigger)
    .toHaveAttribute("aria-label", i18n.t("rewind.availability.previous"));
  await render("ready");
  await expect.element(trigger).not.toHaveAttribute("aria-disabled", "true");
  client.clear();
});

const reply: StreamItem = {
  kind: "assistant_message",
  id: "reply",
  text: "Done.",
  timestamp: FRIDAY_NIGHT,
};

function renderCompletedFooter(timing: TurnTiming): void {
  act(() =>
    root.render(
      <CompletedTurnFooterRow
        strategy={createNativeStreamStrategy()}
        items={[reply]}
        timing={timing}
        startIndex={0}
        supportsTimelineCursor={false}
      />,
    ),
  );
}

/** How many painted lines each footer label takes. */
function paintedLinesByLabel(element: HTMLElement): Record<string, number> {
  const lines: Record<string, number> = {};
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.textContent ?? "";
    if (!text.trim()) continue;
    const range = document.createRange();
    range.selectNodeContents(walker.currentNode);
    lines[text] = new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top))).size;
  }
  return lines;
}

// The footer shows the duration and swaps to the end timestamp on hover or tap. Neither label
// may be sized by the other: a timestamp with more characters can still paint narrower.
it.each([
  {
    language: "en",
    timing: { completedAt: FRIDAY_NIGHT, durationMs: 26_000 },
    duration: "Worked for 26s",
  },
  // CJK glyphs make the shorter string paint wider in every font.
  {
    language: "ja",
    timing: { completedAt: FRIDAY_NIGHT, durationMs: 59 * 60_000 + 58_000 },
    duration: "作業時間 59m 58s",
  },
])("keeps both timing labels on one line when the chat has room ($language)", async (input) => {
  await i18n.changeLanguage(input.language);

  renderCompletedFooter(input.timing);

  expect(paintedLinesByLabel(host)).toEqual({
    [input.duration]: 1,
    "Friday 11:11 PM": 1,
  });
});

const COMPLETED_TIMING: TurnTiming = { completedAt: FRIDAY_NIGHT, durationMs: 26_000 };

describe("turn stats", () => {
  const metrics: AgentMetric[] = [
    { label: "Model", value: "opus" },
    { label: "Cost", value: "$0.42", tone: "warning" },
  ];

  function renderFooterWithMetrics(turnMetrics?: AgentMetric[]): void {
    act(() =>
      root.render(
        <PortalProvider>
          <CompletedTurnFooterRow
            strategy={createNativeStreamStrategy()}
            items={[reply]}
            timing={COMPLETED_TIMING}
            startIndex={0}
            supportsTimelineCursor={false}
            turnMetrics={turnMetrics}
          />
          <FloatingPanelPortalHost />
        </PortalProvider>,
      ),
    );
  }

  it("has no trigger when the provider reported nothing for the turn", () => {
    renderFooterWithMetrics(undefined);

    expect(page.getByRole("button", { name: "Turn stats" }).elements()).toHaveLength(0);
  });

  it("shows the turn's metrics while the pointer is on the trigger", async () => {
    renderFooterWithMetrics(metrics);

    await page.getByRole("button", { name: "Turn stats" }).hover();

    const card = page.getByRole("dialog", { name: "Turn stats" });
    await expect.element(card).toBeVisible();
    await expect.element(card.getByText("Model")).toBeVisible();
    await expect.element(card.getByText("opus")).toBeVisible();
    await expect.element(card.getByText("Tokens")).toBeVisible();
    await expect.element(card.getByText("Cache hit")).toBeVisible();
    expect(card.getByText("—").elements()).toHaveLength(2);
    await expect.element(card.getByText("$0.42")).toBeVisible();
  });

  it("keeps the footer's height when the trigger appears", () => {
    renderFooterWithMetrics(undefined);
    const without = host.getBoundingClientRect().height;

    renderFooterWithMetrics(metrics);

    expect(host.getBoundingClientRect().height).toBe(without);
  });
});

const projectedReply: StreamItem = {
  kind: "plugin",
  id: "genui/reply/1",
  source: {
    kind: "assistant_message",
    id: "reply",
    messageId: "provider-reply-1",
    text: 'Done.\n\n```ui\nCard("Summary", [])\n```',
    timelineCursor: { epoch: "e1", seq: 5, anchorSeq: 5 },
    timestamp: FRIDAY_NIGHT,
  },
  timelineCursor: { epoch: "e1", seq: 5, anchorSeq: 5 },
  timestamp: FRIDAY_NIGHT,
  pluginId: "genui",
  pluginItemId: "reply/1",
  itemKind: "genui-block",
  version: 1,
  data: {},
};

it("renders copy, fork, and duration for a plugin-projected assistant reply", () => {
  const onFork = vi.fn();

  act(() =>
    root.render(
      <CompletedTurnFooterRow
        strategy={createNativeStreamStrategy()}
        items={[projectedReply]}
        timing={COMPLETED_TIMING}
        startIndex={0}
        supportsTimelineCursor={true}
        onForkAssistantTurn={onFork}
      />,
    ),
  );

  expect(page.getByRole("button", { name: "Copy turn" }).elements()).toHaveLength(1);
  expect(page.getByRole("button", { name: "Fork chat from here" }).elements()).toHaveLength(1);
  expect(host.textContent).toContain("Worked for 26s");
});

const rerollFixtureAnswer = {
  ...reply,
  messageId: "reply",
  timelineCursor: { epoch: "fixture", seq: 2 },
} as Extract<StreamItem, { kind: "assistant_message" }>;
const rerollFixtureClient = {} as NonNullable<
  React.ComponentProps<typeof LatestAssistantAnswerActions>["client"]
>;

it("places the actual reroll button to the left of copy on the same footer row", async () => {
  await i18n.changeLanguage("en");
  host.style.width = "320px";
  const reroll = vi.fn(async () => {});
  const items = [rerollFixtureAnswer];
  const onFork = vi.fn();
  const leadingActions = React.createElement(LatestAssistantAnswerActions, {
    active: true,
    latest: true,
    tail: true,
    writable: true,
    ready: true,
    waiting: false,
    item: rerollFixtureAnswer,
    plainTurnIssue: null,
    client: rerollFixtureClient,
    serverId: "fixture",
    agentId: "fixture",
    editSupported: false,
    omitSupported: false,
    rerollSupported: false,
    branchReroll: reroll,
  });
  act(() =>
    root.render(
      <CompletedTurnFooterRow
        strategy={createNativeStreamStrategy()}
        items={items}
        timing={COMPLETED_TIMING}
        startIndex={0}
        supportsTimelineCursor={true}
        onForkAssistantTurn={onFork}
        leadingActions={leadingActions}
      />,
    ),
  );
  const rerollButton = host.querySelector('[data-testid="branch-reroll-answer"]')!;
  const copyButton = host.querySelector('[aria-label="Copy turn"]')!;
  expect(host.querySelectorAll('[data-testid="branch-reroll-answer"]')).toHaveLength(1);
  const roll = rerollButton.getBoundingClientRect();
  const copy = copyButton.getBoundingClientRect();
  const fork = host.querySelector('[aria-label="Fork chat from here"]')!.getBoundingClientRect();
  expect(copy.left - roll.right).toBeGreaterThan(0);
  expect(Math.abs(copy.left - roll.right - (fork.left - copy.right))).toBeLessThanOrEqual(1);
  expect(Math.abs(roll.top + roll.height / 2 - (copy.top + copy.height / 2))).toBeLessThanOrEqual(
    2,
  );
  await act(async () => (rerollButton as HTMLElement).click());
  expect(reroll).toHaveBeenCalledTimes(1);
});

it("forks at the closing thought and offers no Copy action without a reply", async () => {
  const fork = Promise.withResolvers<Parameters<AssistantTurnForkHandler>[0]>();
  const thought: StreamItem = {
    kind: "thought",
    id: "after",
    text: "finished",
    status: "ready",
    timestamp: FRIDAY_NIGHT,
    timelineCursor: { epoch: "e", seq: 4, anchorSeq: 4 },
  };
  act(() =>
    root.render(
      <PortalProvider>
        <CompletedTurnFooterRow
          strategy={createNativeStreamStrategy()}
          items={[thought]}
          timing={COMPLETED_TIMING}
          startIndex={0}
          supportsTimelineCursor
          onForkAssistantTurn={fork.resolve}
        />
        <FloatingPanelPortalHost />
      </PortalProvider>,
    ),
  );
  expect(host.textContent).toContain("Worked for 26s");
  expect(page.getByRole("button", { name: "Copy turn" }).elements()).toHaveLength(0);
  await page.getByRole("button", { name: "Fork chat from here" }).click();
  await page.getByRole("menuitem", { name: "Fork in a new tab" }).click();
  expect(await fork.promise).toEqual({
    target: "tab",
    boundary: { boundaryCursor: { epoch: "e", seq: 4 } },
  });
});

it("shows the running command during a follow-up, then clears the wait hint on reply", async () => {
  await i18n.changeLanguage("ko");
  const render = async (firstResponseStatus: "command" | "followUp" | null) => {
    await act(async () =>
      root.render(
        <TurnFooter
          isRunning
          host={null}
          inFlightTurnStartedAt={new Date(NOW.getTime() - 380000)}
          firstResponseStatus={firstResponseStatus}
          strategy={createNativeStreamStrategy()}
          supportsTimelineCursor={false}
        />,
      ),
    );
  };
  await render("command");
  await expect
    .element(page.getByTestId("turn-first-response-wait"))
    .toHaveTextContent("명령 실행 중 · 응답 대기");
  await render("followUp");
  expect(host.textContent).toContain("추가 질문 응답 대기 중");
  await render(null);
  expect(host.querySelector('[data-testid="turn-first-response-wait"]')).toBeNull();
});
