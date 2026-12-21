import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Keep explicit paths. Vitest accepts a partially missing filter list after a merge.
const server = fileURLToPath(new URL("../packages/server/", import.meta.url));
const tests = [
  "agent/external/external",
  "agent/runtime-mcp-config",
  "daemon-e2e/project-lead-links.e2e",
  "agent/owner-memory",
  "agent/local-memory",
  "agent/memory-intelligence",
  "agent/semantic-memory",
  "daemon-e2e/owner-memory.e2e",
  "agent/agent-caller-policy",
  "agent/provider-switch/provider-switch.integration",
  "agent/agent-subscriptions/agent-subscriptions",
  "agent/agent-subscriptions/internal/sqlite-store",
  "agent/agent-subscriptions/integration",
  "agent/finish-subscriptions/finish-subscriptions",
  "agent/finish-subscriptions/internal/json-store",
  "agent/finish-subscriptions/internal/remote-management-outcomes",
  "agent/project-lead-links",
  "agent/project-git-roots",
  "agent/agent-run-state",
  "agent/agent-projections",
  "schedule/service",
  "session/schedule/owner-heartbeat",
  "connected-hosts/memory-search",
  "connected-hosts/permission-inbox.e2e",
  "owner-chat-delegation/worker-handoff.e2e",
  "owner-chat-delegation/local-read.e2e",
  "agent/finish-subscriptions/management-assignment.e2e",
  "agent/mcp-server",
].map((name) => "src/server/" + name + ".test.ts");
for (const file of tests) {
  if (!statSync(join(server, file)).isFile()) throw Error("Missing agent regression suite " + file);
}
const require = createRequire(join(server, "package.json"));
const vitest = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
// Hooks export the caller's index. Git fixtures must use only their own repositories.
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
if (process.platform === "darwin") {
  const probe = spawnSync("codex", ["--version"], { env, stdio: "ignore", timeout: 5000 });
  if (probe.status === 0) env.NEKO_TEST_CODEX_SANDBOX = "1";
  else if (probe.error?.code === "ENOENT")
    console.warn("Codex CLI unavailable. Native macOS sandbox test skipped.");
  else throw Error("Installed Codex CLI failed its version check");
}
const result = spawnSync(
  process.execPath,
  [vitest, "run", "--fileParallelism", "--maxWorkers=3", ...tests],
  { cwd: server, env, stdio: "inherit" },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
if (result.status === 0 && env.NEKO_TEST_CODEX_SANDBOX === "1") {
  const live = spawnSync(
    process.execPath,
    [
      vitest,
      "run",
      "src/server/agent/providers/codex-app-server-agent.local.e2e.test.ts",
      "-t",
      "external coordinator",
    ],
    { cwd: server, env, stdio: "inherit" },
  );
  if (live.error) throw live.error;
  process.exitCode = live.status ?? 1;
}
