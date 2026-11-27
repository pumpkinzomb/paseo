import { page } from "vitest/browser";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import type { TurnTiming } from "@/timeline/turn-time";
import type { StreamItem } from "@/types/stream";
import { createNativeStreamStrategy } from "./strategy-native";
import { CompletedTurnFooterRow } from "./turn-footer";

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
  root = createRoot(host);
});

afterEach(async () => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  await i18n.changeLanguage("en");
  vi.unstubAllGlobals();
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

it("mounts answer controls beside Copy and Fork in the ordinary completed footer", async () => {
  await i18n.changeLanguage("en");
  const renderAnswerActions = vi.fn(() => (
    <button type="button" data-testid="fixture-edit">
      Edit answer
    </button>
  ));
  const forkTurn = vi.fn();
  const item = { ...reply, messageId: "provider-reply" };
  act(() =>
    root.render(
      <CompletedTurnFooterRow
        strategy={createNativeStreamStrategy()}
        items={[item]}
        startIndex={0}
        supportsTimelineCursor={false}
        onForkAssistantTurn={forkTurn}
        renderAnswerActions={renderAnswerActions}
      />,
    ),
  );
  const action = host.querySelector('[data-testid="fixture-edit"]');
  const fork = host.querySelector('[data-testid="assistant-fork-menu-trigger"]');
  const row = host.querySelector('[data-testid="turn-footer"]');
  expect(renderAnswerActions).toHaveBeenCalledWith(item);
  const copy = host.querySelector('[aria-label="Copy turn"]');
  expect(action?.parentElement?.contains(copy)).toBe(true);
  expect(action?.parentElement?.contains(fork)).toBe(true);
  expect(row?.querySelectorAll('[role="button"], button').length).toBeGreaterThanOrEqual(3);
});

it("keeps disabled answer icons focusable and reveals the reason only on hover or focus", async () => {
  await i18n.changeLanguage("en");
  const onEdit = vi.fn();
  const reason = "This turn used tools.";
  const renderAnswerActions = vi.fn(() => (
    <ToolbarButton
      label="Edit answer"
      disabled
      focusableDisabled
      tooltip={reason}
      tooltipSide="top"
      accessibilityHint={reason}
      onPress={onEdit}
    >
      <span aria-hidden>✎</span>
    </ToolbarButton>
  ));
  act(() =>
    root.render(
      <CompletedTurnFooterRow
        strategy={createNativeStreamStrategy()}
        items={[reply]}
        startIndex={0}
        supportsTimelineCursor={false}
        renderAnswerActions={renderAnswerActions}
      />,
    ),
  );
  const action = page.getByRole("button", { name: "Edit answer" });
  const button = action.element();
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(host.textContent).not.toContain(reason);
  await action.hover();
  await expect.element(page.getByText(reason)).toBeVisible();
  await page.getByRole("button", { name: "Copy turn" }).hover();
  await expect.element(page.getByText(reason)).not.toBeInTheDocument();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  act(() => (button as HTMLElement).focus());
  await expect.element(page.getByText(reason)).toBeVisible();
  act(() => (button as HTMLElement).click());
  expect(onEdit).not.toHaveBeenCalled();
});
