import { chromeSiteRoot } from "@getpaseo/protocol/browser-automation/routing";
export const externalSiteHome = chromeSiteRoot;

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

// Only fresh user actions can start the picker. Never persist or infer that
// intent from a restored tab, an agent URL, a page redirect or a popup.
const freshSites = new Map<string, { site: string; timer: ReturnType<typeof setTimeout> }>();
export function chromePanelAction(sharing: boolean, freshSite?: string) {
  if (sharing) return "stop";
  return freshSite && exactChromeHome(freshSite) ? "launch" : "start";
}
export function exactChromeHome(raw?: string) {
  const root = externalSiteHome(raw);
  return raw && root && new URL(raw).href === root ? root : null;
}
export function queueChromeHome(browserId: string, site: string) {
  if (!exactChromeHome(site)) return;
  const prior = freshSites.get(browserId);
  if (prior) clearTimeout(prior.timer);
  freshSites.set(browserId, { site, timer: setTimeout(() => freshSites.delete(browserId), 15000) });
}
export function takeChromeHome(browserId: string) {
  const entry = freshSites.get(browserId);
  if (!entry) return;
  clearTimeout(entry.timer);
  freshSites.delete(browserId);
  return entry.site;
}

// A submitted address can start Chrome only from a fresh tab. Never lose a path or an existing partition.
export function submittedChromeHome(
  url: string,
  currentUrl: string | null | undefined,
  sharing: boolean,
) {
  if (sharing || (currentUrl && currentUrl !== "about:blank")) return null;
  return exactChromeHome(url);
}
