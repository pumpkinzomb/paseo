const PNG = "image/png";
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

interface ScreenshotClipboardItem {
  types: readonly string[];
  getType(type: string): Promise<unknown>;
}

/** The paste fallback returns only a PNG to the still-focused application frame. */
export async function readScreenshotForPaste({
  canRead,
  readClipboard,
}: {
  canRead(): boolean;
  readClipboard(): Promise<readonly ScreenshotClipboardItem[]>;
}): Promise<string | null> {
  if (!canRead()) return null;
  const items = await readClipboard();
  if (!canRead()) return null;
  const screenshot = items.find((item) => item.types.includes(PNG));
  if (!screenshot) return null;
  const png = await screenshot.getType(PNG);
  if (!(png instanceof Blob) || png.size === 0 || !canRead()) return null;
  if (png.size > MAX_IMAGE_BYTES) throw new Error("Clipboard image is too large.");
  const bytes = await png.arrayBuffer();
  return canRead() ? Buffer.from(bytes).toString("base64") : null;
}
