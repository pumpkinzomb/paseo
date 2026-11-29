import { getResidentBrowserWebview } from "../resident-webviews";

// No OS cursor movement, no page script, and no pointer events intercepted.
export function showBrowserAutomationPointer(
  browserId: string,
  x: number,
  y: number,
  pressed = false,
): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const webview = getResidentBrowserWebview(browserId);
  const anchor = webview?.parentElement;
  if (!webview || !anchor || !anchor.closest('[data-testid^="browser-webview-clip-"]')) return;
  const old = anchor.querySelector<HTMLElement>("[data-automation-pointer]");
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
  if (!old) anchor.appendChild(pointer);
  const revision = String(Number(pointer.dataset.revision || 0) + 1);
  pointer.dataset.revision = revision;
  setTimeout(() => {
    if (pointer.dataset.revision === revision) pointer.remove();
  }, 650);
}
