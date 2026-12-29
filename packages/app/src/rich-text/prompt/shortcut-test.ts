/** Playwright uses the platform modifier of the Chromium host. */
export function primaryShortcut(key: string): string {
  const modifier = /Mac/.test(navigator.platform) ? "Meta" : "Control";
  return "{" + modifier + ">}" + key + "{/" + modifier + "}";
}
