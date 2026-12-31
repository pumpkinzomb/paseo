import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Launch the signed native CLI with an empty session. Never submit a user
// message, pass credentials, run project hooks or open an interactive login.
async function initialize() {
  if (process.platform !== "darwin") return;
  const home = homedir();
  const bin = await realpath(join(home, ".local/bin/claude"));
  const opts = {
    cwd: "/",
    timeout: 5000,
    maxBuffer: 256 * 1024,
    env: {
      HOME: home,
      PATH: "/usr/bin:/bin",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
  };
  await execute(
    "/usr/bin/codesign",
    [
      "--verify",
      "--strict",
      "-R",
      '=anchor apple generic and identifier "com.anthropic.claude-code" and certificate leaf[subject.OU] = "Q6L2SF6YDW"',
      bin,
    ],
    opts,
  );
  const session = execute(
    bin,
    [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--tools",
      "",
      "--no-session-persistence",
      "--strict-mcp-config",
      "--settings",
      '{"disableAllHooks":true}',
    ],
    opts,
  );
  const input = session.child.stdin;
  input?.on("error", () => undefined);
  input?.end(
    JSON.stringify({
      type: "control_request",
      request_id: "usage-startup",
      request: { subtype: "initialize" },
    }) + "\n",
  );
  await session;
}
export function createClaudeWake(start = initialize, now = Date.now) {
  let pending: Promise<void> | undefined;
  let next = 0;
  let lastExpiry: number | undefined;
  let attempts = 0;
  return (expiry: number) => {
    if (pending) return pending;
    // Initialization may finish without rotating the credential. Only a later
    // expired read may retry it, once, with the same global cooldown.
    if (now() < next || (lastExpiry === expiry && attempts >= 2)) return Promise.resolve();
    attempts = lastExpiry === expiry ? attempts + 1 : 1;
    lastExpiry = expiry;
    next = now() + 30 * 60_000;
    pending = Promise.resolve()
      .then(start)
      .catch(() => undefined)
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
}
