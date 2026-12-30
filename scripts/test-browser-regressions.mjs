import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
function check(stage, cwd, args) {
  console.log("[browser] " + stage);
  const result = spawnSync(process.execPath, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error("[browser] " + stage + " failed (" + (result.signal ?? result.status) + ")");
}

// Broad filters pick up future tests. Vitest accepts a partially missing filter list,
// so also require the critical regression fixtures after upstream merges.
function suite(pkg, filters, required) {
  const cwd = join(root, "packages", pkg);
  for (const file of required)
    if (!existsSync(join(cwd, file))) throw new Error("[browser] missing " + pkg + "/" + file);
  const resolve = createRequire(join(cwd, "package.json")).resolve;
  const vitest = join(dirname(resolve("vitest/package.json")), "vitest.mjs");
  check(pkg, cwd, [vitest, "run", "--maxWorkers=2", "--passWithNoTests=false", ...filters]);
}
suite(
  "protocol",
  ["src/browser-automation/", "src/messages.browser-automation.test.ts"],
  [
    "src/browser-automation/routing.test.ts",
    "src/browser-automation/rpc-schemas.test.ts",
    "src/messages.browser-automation.test.ts",
  ],
);
suite(
  "desktop",
  ["src/features/browser-", "src/features/chrome-share.test.ts"],
  [
    "src/features/chrome-share.test.ts",
    "src/features/browser-automation/service.test.ts",
    "src/features/browser-webviews/passkeys.test.ts",
    "src/features/browser-capture.test.ts",
    "src/features/browser-proxy/internal/socks5.test.ts",
  ],
);
check("Chrome panel", root, ["scripts/test-chrome-panel.mjs"]);
const memoryViews = [
  "src/components/sidebar/memory-network.browser.test.ts",
  "src/components/sidebar/memory-map.test.ts",
  "src/components/sidebar/sidebar-lead-identity.browser.test.tsx",
];
suite(
  "app",
  [...memoryViews, "src/desktop/browser/", "src/desktop/window-chrome-host.test.ts"],
  [
    "automation/handler.test.ts",
    "pane/external-site.test.ts",
    "pane/mirror-input.test.ts",
    "pane/use-chrome-reconnect.test.ts",
    "resident-webviews.browser.test.ts",
    "panel.browser.test.tsx",
    "proxy/internal/use-host-browser-proxy.test.ts",
  ]
    .map((file) => "src/desktop/browser/" + file)
    .concat("src/desktop/window-chrome-host.test.ts", memoryViews),
);
suite(
  "server",
  [
    "src/server/browser-tools/",
    "src/server/config-browser-tools.test.ts",
    "src/server/websocket-server.browser-tools.test.ts",
  ],
  [
    "src/server/browser-tools/tools.test.ts",
    "src/server/browser-tools/broker.test.ts",
    "src/server/config-browser-tools.test.ts",
    "src/server/websocket-server.browser-tools.test.ts",
  ],
);
