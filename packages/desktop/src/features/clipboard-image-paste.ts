const PNG = "image/png";
// Some AppKit producers only advertise the native Uniform Type Identifier.
const MAC_PNG = 'electron application/osclipboard;format="public.png"';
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
  for (const type of [PNG, MAC_PNG]) {
    for (const item of items) {
      if (!canRead()) return null;
      if (!item.types.includes(type)) continue;
      const png = await item.getType(type);
      if (!canRead()) return null;
      if (!(png instanceof Blob) || png.size === 0) continue;
      if (png.size > MAX_IMAGE_BYTES) throw new Error("Clipboard image is too large.");
      const bytes = await png.arrayBuffer();
      return canRead() ? Buffer.from(bytes).toString("base64") : null;
    }
  }
  return null;
}
