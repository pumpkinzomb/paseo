import { join } from "node:path";

const browsers = [
  ["Chrome", "Google Chrome.app", "com.google.Chrome"],
  ["Brave", "Brave Browser.app", "com.brave.Browser"],
  ["Edge", "Microsoft Edge.app", "com.microsoft.edgemac"],
  ["Chromium", "Chromium.app", "org.chromium.Chromium"],
] as const;

// Never accept a bundle id, executable or launch flags from the renderer.
export function installedTabBrowsers(home: string, exists: (path: string) => boolean) {
  return browsers
    .filter(
      ([, file]) => exists(join("/Applications", file)) || exists(join(home, "Applications", file)),
    )
    .map(([name]) => name);
}
export function browserBundle(target: unknown) {
  const match = browsers.find(([name]) => name === target);
  if (!match) throw new Error("Unknown tab browser");
  return match[2];
}
