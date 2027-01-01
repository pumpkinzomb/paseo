import { regressionReceipt } from "./regression-receipt.mjs";
import { withBuildScratch } from "./build-scratch.mjs";
import { spawnSync } from "node:child_process";
import { availableParallelism, loadavg } from "node:os";
import { existsSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Keep explicit paths. Vitest accepts a partially missing filter list after a merge.
const server = fileURLToPath(new URL("../packages/server/", import.meta.url));
const tests = [
  "agent/providers/codex-async-questions",
  "agent/agent-storage",
  "agent/agent-archive",
  "host-workload",
  "host-resources",
  "agent/agent-docker-path",
  "agent/create-agent/create",
  "agent/agent-mcp.e2e",
  "agent/mcp-restart",
  "default-assistant/session.e2e",
  "agent/providers/workspace-command-review",
  "agent/providers/workspace-file-actions",
  "agent/mcp-inline-read-pages",
  "agent/mcp-token-registry",
  "agent/mcp-client-connection",
  "agent/tools/development-task",
  "agent/tools/worker-workspace-read",
  "agent/tools/window-assist",
  "agent/tools/model-pipeline",
  "agent/tools/inspect-local-project",
  "agent/tools/paseo-product-gap",
  "agent/tools/paseo-tool-serialization",
  "agent/tools/usage-projection",
  "agent/project-retrospectives",
  "agent/project-retrospective-store",
  "agent/lead-instruction-profile",
  "workspace-task-finalization",
  "agent/tools/tool-recovery",
  "agent/external/external",
  "agent/external/dot-cli",
  "agent/external/dot-events",
  "agent/external/dot-link",
  "agent/external/native-conversations",
  "agent/external/native-conversations.ipc",
  "agent/external/conversations.browser",
  "authorization/index",
  "agent/host-operations/index",
  "agent/session-role",
  "session/daemon/permission-center",
  "persistence-hooks",
  "agent/tools/tool-registry",
  "agent/tools/connected-workspace-operation.e2e",
  "agent/tools/local-workflow.e2e",
  "agent/permission-response",
  "agent/project-lead-requests",
  "agent/project-lead-reports",
  "agent/delegated-operation-grants",
  "agent/delegated-operation-custody",
  "agent/owner-delegated-operation-control",
  "connected-hosts/delegated-transport",
  "connected-hosts/session",
  "connected-hosts/hosts.e2e",
  "connected-hosts/cleanup-preview.e2e",
  "session/schedule/owner-heartbeat.e2e",
  "owner-chat-delegation/connected.e2e",
  "owner-chat-delegation/remote-project-create.e2e",
  "owner-chat-delegation/admission",
  "owner-chat-delegation/native-card.e2e",
  "owner-chat-delegation/file-edit.e2e",
  "daemon-e2e/project-lead-reports.e2e",
  "daemon-e2e/peer-message-permissions",
  "agent/providers/opencode/v2/permissions",
  "agent/providers/opencode-agent.permission-actions",
  "agent/providers/opencode-agent",
  "agent/providers/claude/agent.model-switch-history",
  "agent/providers/claude/agent",
  "agent/providers/acp-agent",
  "agent/providers/cursor-acp-agent",
  "agent/providers/generic-acp-agent.permission-turn-failure",
  "agent/runtime-mcp-config",
  "agent/tools/project-tool-access",
  "autonomous-task-dependencies",
  "agent/tools/development-delegation.e2e",
  "agent/providers/codex-app-server-agent",
  "daemon-e2e/project-lead-links.e2e",
  "agent/owner-memory",
  "agent/proactive-suggestions",
  "agent/coordinator-review",
  "agent/weekly-review",
  "agent/local-memory",
  "agent/memory-intelligence",
  "agent/context-compaction-policy",
  "agent/semantic-memory",
  "daemon-e2e/owner-memory.e2e",
  "agent/agent-caller-policy",
  "agent/provider-switch/provider-switch.integration",
  "agent/agent-subscriptions/agent-subscriptions",
  "agent/agent-subscriptions/internal/sqlite-store",
  "agent/agent-subscriptions/integration",
  "agent/worker-closeout",
  "agent/finish-subscriptions/finish-subscriptions",
  "agent/finish-subscriptions/internal/json-store",
  "agent/finish-subscriptions/internal/remote-management-outcomes",
  "agent/remote-workspace-task-proof",
  "daemon-e2e/remote-workspace-task-proof.e2e",
  "daemon-e2e/remote-workspace-task-outcome-feed.e2e",
  "agent/project-lead-links",
  "agent/project-git-roots",
  "agent/agent-run-state",
  "agent/agent-projections",
  "agent/account-profile-router",
  "agent/stored-usage-account",
  "registry-index",
  "plugins/usage-sources/index",
  "daemon-e2e/relay-controls.e2e",
  "session/daemon/daemon-session",
  "relay-settings",
  "relay-runtime",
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
  await withBuildScratch("agent-tests", async (dir) => {
    const profile = join(dir, "zsh");
    mkdirSync(profile, { mode: 0o700 });
    Object.assign(env, { TMPDIR: dir, TMP: dir, TEMP: dir, ZDOTDIR: profile });
    // Resolve Apple's developer-tool shim once for Git-heavy fixtures.
    // Leave custom Git installations and other tools on their original PATH.
    const probe = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8", env, timeout: 5000 });
    if (probe("/usr/bin/which", ["git"]).stdout?.trim() === "/usr/bin/git") {
      const found = probe("/usr/bin/xcrun", ["--find", "git"]);
      const binary = found.stdout?.trim();
      if (
        found.status === 0 &&
        binary?.startsWith("/") &&
        binary.endsWith("/git") &&
        binary !== "/usr/bin/git"
      ) {
        const actual = probe(binary, ["--version"]);
        const system = probe("/usr/bin/git", ["--version"]);
        if (actual.status === 0 && system.status === 0 && actual.stdout === system.stdout) {
          const bin = join(dir, "bin");
          mkdirSync(bin, { mode: 0o700 });
          // Apple Git locates templates relative to argv[0]. A symlink into
          // scratch breaks git init and silently omits .git/info/exclude.
          writeFileSync(
            join(bin, "git"),
            "#!/bin/sh\nexec '" + binary.replaceAll("'", "'\\''") + '\' "$@"\n',
            { mode: 0o700, flag: "wx" },
          );
          const sample = join(dir, "git-template-check");
          const init = probe(join(bin, "git"), ["init", "--quiet", sample]);
          if (init.status === 0 && existsSync(join(sample, ".git/info/exclude"))) {
            env.PATH = bin + ":" + env.PATH;
          } else {
            console.warn("Git template probe failed. Keeping the system Git launcher.");
          }
        }
      }
    }
    runTests();
  });
} else runTests();

function checkDesktop() {
  if (process.platform === "darwin") {
    const desktop = fileURLToPath(new URL("../packages/desktop/", import.meta.url));
    const desktopRequire = createRequire(join(desktop, "package.json"));
    const desktopVitest = join(
      dirname(desktopRequire.resolve("vitest/package.json")),
      "vitest.mjs",
    );
    const native = spawnSync(
      process.execPath,
      [
        desktopVitest,
        "run",
        "src/features/personal-chat.test.ts",
        "src/features/google-agenda.test.ts",
        "src/features/calendar-brief.test.ts",
        "src/features/resource-monitor.test.ts",
      ],
      { cwd: desktop, env, stdio: "inherit" },
    );
    if (native.error) throw native.error;
    if (native.status !== 0) {
      process.exitCode = native.status ?? 1;
      return;
    }
    const probe = spawnSync("codex", ["--version"], { env, stdio: "ignore", timeout: 5000 });
    if (probe.status === 0) env.NEKO_TEST_CODEX_SANDBOX = "1";
    else if (probe.error?.code === "ENOENT")
      console.warn("Codex CLI unavailable. Native macOS sandbox test skipped.");
    else throw Error("Installed Codex CLI failed its version check");
  }
  return true;
}
function runTests() {
  if (!checkDesktop()) return;
  const runtimeTest = spawnSync(
    process.execPath,
    [
      "--test",
      fileURLToPath(new URL("./managed-dependency-package.test.mjs", import.meta.url)),
      fileURLToPath(new URL("./regression-receipt.test.mjs", import.meta.url)),
      fileURLToPath(new URL("./queue-signed-maintenance.test.mjs", import.meta.url)),
      fileURLToPath(new URL("./retire-expired-local-builds.test.mjs", import.meta.url)),
      ...(process.platform === "darwin"
        ? [
            fileURLToPath(
              new URL(
                "../packages/desktop/scripts/installed-dependencies.test.cjs",
                import.meta.url,
              ),
            ),
          ]
        : []),
      fileURLToPath(
        new URL("./launch-signed-maintenance-in-login-session.test.mjs", import.meta.url),
      ),
    ],
    { env, stdio: "inherit" },
  );
  if (runtimeTest.error) throw runtimeTest.error;
  if (runtimeTest.status !== 0) {
    process.exitCode = runtimeTest.status ?? 1;
    return;
  }
  const cli = fileURLToPath(new URL("../packages/cli/", import.meta.url));
  const cliRequire = createRequire(join(cli, "package.json"));
  const cliVitest = join(dirname(cliRequire.resolve("vitest/package.json")), "vitest.mjs");
  const docker = spawnSync(
    process.execPath,
    [cliVitest, "run", "src/commands/public-build.test.ts", "--passWithNoTests=false"],
    { cwd: cli, env, stdio: "inherit" },
  );
  if (docker.error) throw docker.error;
  if (docker.status !== 0) {
    process.exitCode = docker.status ?? 1;
    return;
  }
  if (process.env.NEKO_REGRESSION_MODE === "record") env.CI = "1";
  const receipt = regressionReceipt({
    root: dirname(dirname(fileURLToPath(import.meta.url))),
    env,
    mode: process.platform === "darwin" ? process.env.NEKO_REGRESSION_MODE : undefined,
  });
  if (receipt.reuse)
    console.log(
      "Verified matching local server regression result. Running package and live checks separately.",
    );
  else if (!runServerTests()) return;
  if (env.NEKO_TEST_CODEX_SANDBOX === "1") {
    const live = spawnSync(
      process.execPath,
      [
        vitest,
        "run",
        "src/server/agent/providers/codex-app-server-agent.local.e2e.test.ts",
        "-t",
        "external coordinator|native Codex manager turn",
      ],
      { cwd: server, env, stdio: "inherit" },
    );
    if (live.error) throw live.error;
    process.exitCode = live.status ?? 1;
  }
  receipt.finish(!process.exitCode);
}

function runServerTests() {
  // Real shell startup competes with the other suites on busy macOS build hosts.
  const workers = process.platform === "darwin" && loadavg()[0] >= availableParallelism() ? 2 : 3;
  console.log("Agent regression workers:", workers);
  const browser = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./test-browser-regressions.mjs", import.meta.url))],
    { env, stdio: "inherit" },
  );
  if (browser.error) throw browser.error;
  if (browser.status !== 0) {
    process.exitCode = browser.status ?? 1;
    return false;
  }
  if (!checkAccountAndRelayContracts(workers)) return false;
  const result = spawnSync(
    process.execPath,
    [vitest, "run", "--fileParallelism", "--maxWorkers=" + workers, ...tests],
    { cwd: server, env, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
  if (result.status === 0) {
    const role = spawnSync(
      process.execPath,
      [
        vitest,
        "run",
        "src/server/agent/agent-manager.test.ts",
        "src/server/session.test.ts",
        "src/server/plugins/agent-tools.e2e.test.ts",
        "-t",
        "remote session management needs host rights|queues behind a running turn, preserves title|automatic compaction|lead checkpoint is durable|eligible account after verified primary exhaustion|persisted automatic binding|live management automation|lead group archive|assistant lifecycle|queued MCP restart|group deletion leaves an already registering|turn scratch isolates|connected document tool publishes",
        "--passWithNoTests=false",
      ],
      { cwd: server, env, stdio: "inherit" },
    );
    if (role.error) throw role.error;
    if (role.status !== 0) {
      process.exitCode = role.status ?? 1;
      return;
    }
  }
  return result.status === 0;
}

// The normal server filters never see plugin sources or client-side expiry timers.
function checkAccountAndRelayContracts(workers) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const suites = [
    "plugins/claude-usage-source/server/claude-startup.test.ts",
    "plugins/claude-usage-source/server/usage.test.ts",
    "packages/app/src/usage/model.test.ts",
    "packages/app/src/usage/copy.test.ts",
    "packages/app/src/utils/agent-snapshots.test.ts",
    "packages/app/src/screens/project-account-order.test.ts",
    "packages/app/src/devices/relay-server-form.test.ts",
    "packages/app/src/devices/relay-hint.test.ts",
  ];
  for (const suite of suites)
    if (!statSync(join(root, suite)).isFile())
      throw Error("Missing account or relay regression suite " + suite);
  const result = spawnSync(
    process.execPath,
    [vitest, "run", "--maxWorkers=" + workers, ...suites],
    { cwd: root, env, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
  return result.status === 0;
}
