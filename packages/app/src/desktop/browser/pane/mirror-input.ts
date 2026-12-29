// The stream uses object-fit: contain. Never treat letterboxing as page content.
export function mirrorPoint(
  rect: { left: number; top: number; width: number; height: number },
  naturalWidth: number,
  naturalHeight: number,
  clientX: number,
  clientY: number,
) {
  const scale = Math.min(rect.width / naturalWidth, rect.height / naturalHeight);
  const width = naturalWidth * scale,
    height = naturalHeight * scale;
  const x = (clientX - rect.left - (rect.width - width) / 2) / width;
  const y = (clientY - rect.top - (rect.height - height) / 2) / height;
  return x >= 0 && x < 1 && y >= 0 && y < 1 ? { x, y } : null;
}

export function selectionRect(
  start: { x: number; y: number },
  end: { x: number; y: number },
  width: number,
  height: number,
) {
  const x = Math.floor(Math.min(start.x, end.x) * width);
  const y = Math.floor(Math.min(start.y, end.y) * height);
  const w = Math.ceil(Math.max(start.x, end.x) * width) - x;
  const h = Math.ceil(Math.max(start.y, end.y) * height) - y;
  return w >= 4 && h >= 4 && x >= 0 && y >= 0 && x + w <= width && y + h <= height
    ? { x, y, width: w, height: h }
    : null;
}

export function mirrorShortcut(
  event: Pick<
    KeyboardEvent,
    "key" | "code" | "isComposing" | "keyCode" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey"
  >,
  mode: "page" | "edit" | "multi" | "search",
) {
  if (event.isComposing || event.keyCode === 229 || event.altKey) return;
  if (event.metaKey || event.ctrlKey) {
    if (event.shiftKey) return;
    if (event.code === "KeyF" || event.key.toLowerCase() === "f") return "search";
    if (event.code === "KeyR" || event.key.toLowerCase() === "r") return "reload";
    return;
  }
  return fieldShortcut(event.key, event.shiftKey, mode);
}
function fieldShortcut(key: string, shiftKey: boolean, mode: string) {
  if (key === "Escape") return "escape";
  if (key === "Tab" && mode !== "search") return shiftKey ? "previousField" : "nextField";
  if (key === "Enter") {
    if (mode === "search") return shiftKey ? "previous" : "find";
    if (mode === "multi" && shiftKey) return;
    return "enter";
  }
  if (mode === "page" && key === "ArrowDown") return "down";
  if (mode === "page" && key === "ArrowUp") return "up";
}
