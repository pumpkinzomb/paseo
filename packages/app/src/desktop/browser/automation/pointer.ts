interface Point {
  x: number;
  y: number;
  pressed: boolean;
}
const points = new WeakMap<HTMLElement, Point>();
const indicators = new WeakMap<HTMLElement, HTMLElement>();

export function hideBrowserAutomationPointer(webview: HTMLElement): void {
  indicators.get(webview)?.remove();
  indicators.delete(webview);
}

export function clearBrowserAutomationPointer(webview: HTMLElement): void {
  points.delete(webview);
  hideBrowserAutomationPointer(webview);
}

// No OS cursor movement, no page script, and no pointer events intercepted.
export function showBrowserAutomationPointer(
  webview: HTMLElement,
  x: number,
  y: number,
  pressed = false,
): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  points.set(webview, { x, y, pressed });
  presentBrowserAutomationPointer(webview);
}

export function presentBrowserAutomationPointer(webview: HTMLElement): void {
  const anchor = webview.parentElement;
  const point = points.get(webview);
  if (!point || !anchor) return;
  if (
    anchor.dataset.paseoPresentedGuest !== "true" &&
    (anchor.dataset.paseoPaneOwnsGuest === "true" ||
      !anchor.closest('[data-testid^="browser-webview-clip-"]'))
  )
    return;
  const { x, y, pressed } = point;
  const old = indicators.get(webview);
  const pointer = old ?? anchor.ownerDocument.createElement("div");
  pointer.setAttribute("data-automation-pointer", "");
  pointer.setAttribute("aria-hidden", "true");
  Object.assign(pointer.style, {
    position: "absolute",
    width: "16px",
    height: "16px",
    borderRadius: "50%",
    border: "2px solid white",
    background: pressed ? "#f59e0b" : "#4f46e5",
    boxShadow: "0 0 0 2px #312e81",
    zIndex: "10",
    pointerEvents: "none",
    transition: "left 110ms linear, top 110ms linear",
    left: `${x - 8}px`,
    top: `${y - 8}px`,
  });
  if (pointer.parentElement !== anchor) anchor.appendChild(pointer);
  indicators.set(webview, pointer);
}
