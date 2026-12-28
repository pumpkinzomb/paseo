import { useEffect, useState } from "react";
import { chromeHintKey } from "./external-site";

// A shortcut only. Never restore a grant, launch Chrome or read its profile.
export function useChromeReconnect(
  profile: string,
  visibleSite: string | null,
  connectedSite: string | undefined,
  browserName = "Chrome",
) {
  const [available, setAvailable] = useState<{
    key: string;
    profile: string;
    site: string;
    target: string;
  } | null>(null);
  useEffect(() => {
    let active = true;
    setAvailable(null);
    const site = connectedSite ?? visibleSite;
    if (!site) return;
    void chromeHintKey(profile, site)
      .then((key) => {
        if (!active || !key) return;
        if (connectedSite) {
          localStorage.setItem(key, browserName);
        } else {
          const value = localStorage.getItem(key);
          const target = value === "1" ? "Chrome" : value;
          if (target && ["Chrome", "Edge", "Brave", "Chromium"].includes(target))
            setAvailable({ key, profile, site, target });
        }
        return;
      })
      .catch(() => {
        /* Storage can be disabled. Manual sharing remains available. */
      });
    return () => {
      active = false;
    };
  }, [profile, visibleSite, connectedSite, browserName]);
  if (!available || available.profile !== profile || available.site !== visibleSite) return null;
  return {
    target: available.target,
    host: new URL(available.site).hostname,
    forget: () => {
      setAvailable(null);
      try {
        localStorage.removeItem(available.key);
      } catch {
        /* Storage is unavailable. */
      }
    },
  };
}
