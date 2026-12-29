// Decide the engine separately from revealing an already running guest.
export type BrowserPurpose = "research" | "interactive" | "together";
export function chromeSiteRoot(raw?: string | null) {
  if (!raw || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !/\.[a-z]{2,}$/i.test(url.hostname) ||
    /\.(local|localhost|internal|home|lan|arpa)$/i.test(url.hostname) ||
    [
      "accounts.google.com",
      "myaccount.google.com",
      "login.microsoftonline.com",
      "appleid.apple.com",
      "auth.openai.com",
    ].includes(url.hostname)
  )
    return null;
  return url.origin + "/";
}
export function browserRoute(purpose: BrowserPurpose, url?: string) {
  if (purpose === "research") return "public-read";
  if (purpose === "interactive") return "agent";
  return chromeSiteRoot(url) ? "chrome" : "shared";
}
