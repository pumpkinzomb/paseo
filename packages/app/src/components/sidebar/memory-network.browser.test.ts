import { expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { mountNetwork } from "./memory-network.web";
import { buildMemoryMap } from "./memory-map";
it("drags a live memory node, zooms around the cursor, and destroys the graph", async () => {
  await page.viewport(640, 480);
  const host = document.createElement("div");
  host.style.cssText = "width:480px;height:360px;position:fixed;top:0;left:0";
  document.body.append(host);
  const data = buildMemoryMap(
    ["a", "b", "c"].map((key) => ({
      key,
      text: key === "a" ? "[[b]] [[c]]" : "note",
      source: { kind: "settings" as const },
      updatedAt: new Date(0).toISOString(),
    })),
    [],
    false,
  );
  const graph = mountNetwork(
    host,
    data,
    { accent: "#99ccaa", bg: "#111111", fg: "#ffffff", muted: "#999999", warning: "#dd9966" },
    vi.fn(),
  );
  try {
    const node = data.nodes[0]!;
    await graph.settled;
    const canvas = host.querySelector("canvas")!;
    const before = graph.scale();
    canvas.dispatchEvent(
      new WheelEvent("wheel", {
        clientX: 240,
        clientY: 180,
        deltaY: -80,
        bubbles: true,
        cancelable: true,
        view: window,
      }),
    );
    await vi.waitFor(() => expect(graph.scale()).toBeGreaterThan(before));
    const start = graph.screen(node);
    const original = node.x!;
    await userEvent.hover(canvas, { position: start });
    await vi.waitFor(() => expect(graph.hovered() === node).toBe(true));
    await userEvent.dragAndDrop(canvas, canvas, {
      sourcePosition: start,
      targetPosition: { x: start.x + 75, y: start.y + 20 },
    });
    expect(Math.abs(node.x! - original)).toBeGreaterThan(10);
    expect(data.links).toHaveLength(2);
  } finally {
    graph.destroy();
    host.remove();
  }
  expect(host.childElementCount).toBe(0);
});
