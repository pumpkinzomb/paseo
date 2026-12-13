import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { StatusIcon } from "./status-icon";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("centers the standalone waiting mark in the same slot as the running mark", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    async function render(bucket: "running" | "waiting") {
      await act(async () => {
        root.render(
          <StatusIcon standalone statusBucket={bucket} backdrop="surfaceSidebar">
            {null}
          </StatusIcon>,
        );
      });
      const slot = host.firstElementChild;
      const frame = host.querySelector(
        bucket === "running"
          ? '[data-testid="status-ring"]'
          : '[data-testid="status-waiting-ring"]',
      );
      if (!slot || !frame) throw new Error("Expected the status mark and its slot");
      const outer = slot.getBoundingClientRect();
      const inner = frame.getBoundingClientRect();
      expect(inner.width).toBeGreaterThan(0);
      return {
        x: inner.left + inner.width / 2 - (outer.left + outer.width / 2),
        y: inner.top + inner.height / 2 - (outer.top + outer.height / 2),
      };
    }

    const running = await render("running");
    const waiting = await render("waiting");
    expect(waiting.x).toBeCloseTo(running.x);
    expect(waiting.y).toBeCloseTo(running.y);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
