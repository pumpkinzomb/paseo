import path from "node:path";
import { readDaemonInstance, stopDaemonInstance } from "@getpaseo/server/daemon-control";
import { matchesOwnedQuitDaemon, type OwnedQuitTarget } from "./quit-owned-daemon.js";

async function main(): Promise<void> {
  const target = JSON.parse(process.argv[2] ?? "") as OwnedQuitTarget;
  if (!target || !path.isAbsolute(target.home) || !target.identity) {
    throw new Error("Invalid desktop daemon quit scope");
  }
  const live = await readDaemonInstance(target.home);
  if (!live) return;
  // Windows lacks getuid; the earlier owned-launch proof and same-user lock
  // still bind the helper to the originally started supervisor.
  const uid = process.getuid?.() ?? target.identity.uid;
  if (!matchesOwnedQuitDaemon(target.identity, live, uid)) {
    throw new Error("Desktop daemon was replaced before quit; refusing to stop it");
  }
  await stopDaemonInstance(target.home, {
    instance: live,
    timeoutMs: 1_200,
    killTimeoutMs: 2_000,
    force: true,
  });
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
