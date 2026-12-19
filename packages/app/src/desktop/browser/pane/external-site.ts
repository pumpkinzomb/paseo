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
