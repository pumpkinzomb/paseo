// Start a fresh navigation. Never forward a challenge URL, callback path or login parameters.
export function externalSiteHome(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    if (!/\.[a-z]{2,}$/i.test(url.hostname) || /\.(local|internal|localhost)$/i.test(url.hostname))
      return null;
    return url.origin + "/";
  } catch {
    return null;
  }
}

// Only accept a canonical root supplied by the sharing bridge or externalSiteHome.
export async function chromeHintKey(profile: string, site: string) {
  if (!profile || externalSiteHome(site) !== site) return null;
  const bytes = new TextEncoder().encode(JSON.stringify([profile, site]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return (
    "neko.chrome.reconnect." +
    Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, "0")).join("")
  );
}

// User bookmarks retain only the canonical HTTPS root, never a page URL or login state.
export function savedSiteRoots(raw: string | null): string[] {
  try {
    const items: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(items)
      ? [
          ...new Set(
            items.filter(
              (item): item is string => typeof item === "string" && externalSiteHome(item) === item,
            ),
          ),
        ]
      : [];
  } catch {
    return [];
  }
}
