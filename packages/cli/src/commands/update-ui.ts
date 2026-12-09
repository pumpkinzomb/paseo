import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Command } from "commander";

const DIGEST = /^[a-f0-9]{64}$/;

async function isActive(directory: string, renderer: string): Promise<boolean> {
  const handle = await open(
    path.join(directory, "renderer-generation-v1.json"),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch(() => null);
  if (!handle) return false;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || info.size > 4096) return false;
    const generation = JSON.parse(await handle.readFile("utf8")) as {
      schemaVersion?: number;
      active?: { renderer?: string };
      trial?: unknown;
    };
    return (
      generation.schemaVersion === 1 &&
      generation.active?.renderer === renderer &&
      generation.trial === null
    );
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

function sendRequest(endpoint: string, digest: string, ackMs: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint);
    let connected = false;
    let response = "";
    const timer = setTimeout(() => finish(new Error("UI updater contact timed out.")), ackMs);
    function finish(error?: Error) {
      clearTimeout(timer);
      socket.destroy();
      if (error && !connected) reject(error);
      else resolve(response === "rejected\n");
    }
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      connected = true;
      socket.end(digest + "\n");
    });
    socket.on("data", (chunk: string) => {
      response += chunk;
      if (response.includes("\n") || response.length > 32) finish();
    });
    socket.on("error", finish);
    socket.on("close", () => finish());
  });
}

async function assertUpdateDirectory(directory: string): Promise<void> {
  const info = await lstat(directory).catch(() => null);
  if (
    !info?.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o777) !== 0o700 ||
    (await realpath(directory)) !== directory
  ) {
    throw new Error("The local signed UI update directory is not available.");
  }
}

export async function requestUiUpdate(
  digest: string,
  directory: string,
  { ackMs = 15_000, verifyMs = 60_000, pollMs = 500 } = {},
): Promise<void> {
  if (digest.length !== 64 || !DIGEST.test(digest))
    throw new Error("Expected the exact 64-character renderer digest.");
  await assertUpdateDirectory(directory);
  if (await isActive(directory, digest)) return;

  const endpoint = path.join(directory, "renderer-request-v1.sock");
  const sock = await lstat(endpoint).catch(() => null);
  if (!sock?.isSocket() || sock.uid !== process.getuid?.() || (sock.mode & 0o777) !== 0o600) {
    throw new Error("Open a version of Neko Agent that supports command-line UI updates.");
  }
  const rejected = await sendRequest(endpoint, digest, ackMs).catch(() => {
    throw new Error("Could not reach the local Neko Agent UI updater.");
  });
  if (rejected && !(await isActive(directory, digest))) {
    throw new Error("The app rejected this renderer offer or another update is in progress.");
  }

  // The window can close before the socket sends a response. Promotion of the
  // exact generation, not the transport ack, is the completion condition.
  const deadline = performance.now() + verifyMs;
  do {
    if (await isActive(directory, digest)) return;
    await sleep(pollMs);
  } while (performance.now() < deadline);
  throw new Error("UI update completion was not verified; the daemon was not asked to restart.");
}

export function createUpdateUiCommand(): Command {
  return new Command("update-ui")
    .description("Apply an exact signed UI update locally without restarting the daemon")
    .argument("<digest>", "Exact renderer digest from the approved local offer")
    .action(async (digest: string, _options: unknown, command: Command) => {
      const selectors = command.optsWithGlobals();
      if (selectors.host || selectors.home)
        throw new Error("UI updates apply to the app on this Mac, not a daemon host or home.");
      if (process.platform !== "darwin")
        throw new Error("Command-line UI updates are only available in the installed macOS app.");
      await requestUiUpdate(
        digest,
        path.join(homedir(), ".paseo-installed", "renderer-updates-v1"),
      );
      process.stdout.write("Signed UI update active. No daemon restart requested.\n");
    });
}
