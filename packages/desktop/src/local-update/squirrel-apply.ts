import { startApprovedSquirrelFeed, type ApprovedLocalArchive } from "./squirrel-feed.js";
export interface NativeSquirrel {
  once(event: "error" | "update-downloaded", listener: (...args: unknown[]) => void): unknown;
  removeListener(
    event: "error" | "update-downloaded",
    listener: (...args: unknown[]) => void,
  ): unknown;
  setFeedURL(feed: { url: string; headers: Record<string, string> }): void;
  checkForUpdates(): void;
  quitAndInstall(): void;
}
interface SquirrelInstall {
  updater: NativeSquirrel;
  archive: ApprovedLocalArchive;
  /** Recheck the durable exact handoff immediately before native commit. */
  assertDurableHandoffReady(): Promise<void>;
  recordNativeCommit(): Promise<void>;
  onReaderOpened?(closed: Promise<void>): void;
}

/** Native check is already a commit, not a status check. On success the native
 * updater has its downloaded copy, and this function waits for actual loopback
 * listener, active sockets and archive FD closure. The caller may then release
 * its archive lease before quitAndInstall can terminate this main process. */
export async function downloadNativeSquirrelUpdate(input: SquirrelInstall): Promise<void> {
  const server = await startApprovedSquirrelFeed(input.archive, input.onReaderOpened);
  try {
    await input.assertDurableHandoffReady();
    await input.recordNativeCommit();
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        input.updater.removeListener("error", failed);
        input.updater.removeListener("update-downloaded", downloaded);
      };
      const failed = () => {
        cleanup();
        reject(Error("native_squirrel_failed"));
      };
      const downloaded = () => {
        cleanup();
        resolve();
      };
      input.updater.once("error", failed);
      input.updater.once("update-downloaded", downloaded);
      try {
        input.updater.setFeedURL(server.feed);
        input.updater.checkForUpdates();
      } catch {
        failed();
      }
    });
  } finally {
    await server.close();
  }
}

export function requestDownloadedSquirrelInstall(updater: NativeSquirrel) {
  updater.quitAndInstall();
  // The next signed bootstrap proves replacement, relaunch and daemon connection.
  return { state: "handoff-requested" } as const;
}

export async function requestNativeSquirrelInstall(input: SquirrelInstall) {
  await downloadNativeSquirrelUpdate(input);
  return requestDownloadedSquirrelInstall(input.updater);
}
