import { EventEmitter } from "node:events";
import { lstat, mkdtemp, realpath, writeFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { withInstalledVersionArchiveLease } from "../../../server/src/server/installed-version-archive-lease.js";
import {
  downloadNativeSquirrelUpdate,
  requestDownloadedSquirrelInstall,
  requestNativeSquirrelInstall,
} from "./squirrel-apply.js";
async function fixture() {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "paseo-native-feed-")));
  const bytes = Buffer.from("signed bundle verified by native fixture separately");
  await writeFile(path.join(directory, "candidate.zip"), bytes, { mode: 0o600 });
  return {
    archive: { directory, sha512: createHash("sha512").update(bytes).digest("hex") },
    clean: () => rm(directory, { recursive: true, force: true }),
  };
}
class Native extends EventEmitter {
  events: string[] = [];
  fail = false;
  setFeedURL() {
    this.events.push("feed");
  }
  checkForUpdates() {
    this.events.push("check");
    queueMicrotask(() => this.emit(this.fail ? "error" : "update-downloaded"));
  }
  quitAndInstall() {
    this.events.push("quit");
  }
}
it("durable exact handoff precedes native commitment, reports only handoff", async () => {
  const f = await fixture(),
    updater = new Native();
  try {
    expect(
      await requestNativeSquirrelInstall({
        updater,
        archive: f.archive,
        async assertDurableHandoffReady() {
          updater.events.push("validate");
        },
        async recordNativeCommit() {
          updater.events.push("durable");
        },
      }),
    ).toEqual({ state: "handoff-requested" });
    expect(updater.events).toEqual(["validate", "durable", "feed", "check", "quit"]);
  } finally {
    await f.clean();
  }
});
it("unready daemon capability never starts native download or quits", async () => {
  const f = await fixture(),
    updater = new Native();
  try {
    await expect(
      requestNativeSquirrelInstall({
        updater,
        archive: f.archive,
        async assertDurableHandoffReady() {
          throw Error("not-ready");
        },
        async recordNativeCommit() {
          throw Error("must-not-run");
        },
      }),
    ).rejects.toThrow("not-ready");
    expect(updater.events).toEqual([]);
  } finally {
    await f.clean();
  }
});
it("native archive rejection does not quit or automatically retry", async () => {
  const f = await fixture(),
    updater = new Native();
  updater.fail = true;
  try {
    await expect(
      requestNativeSquirrelInstall({
        updater,
        archive: f.archive,
        async assertDurableHandoffReady() {},
        async recordNativeCommit() {},
      }),
    ).rejects.toThrow("native_squirrel_failed");
    expect(updater.events).toEqual(["feed", "check"]);
  } finally {
    await f.clean();
  }
});

it("holds the real archive through native HTTP consumption, then releases before quit", async () => {
  const f = await fixture();
  const { dev, ino } = await lstat(f.archive.directory, { bigint: true });
  const deploymentIdentity = { dev: String(dev), ino: String(ino) };
  const deploymentRoot = f.archive.directory;
  const lock = path.join(deploymentRoot, ".version-archive-exclusive-v1.lock");
  const token = "a".repeat(32);
  const assertCurrent = () => true;
  const competingWriter = () =>
    withInstalledVersionArchiveLease(
      { deploymentRoot, deploymentIdentity, operation: { kind: "publish", token }, assertCurrent },
      async () => {},
    );
  let download: Promise<void> | undefined;
  let servedUrl: string | undefined;
  class ReadNative extends Native {
    feed?: { url: string; headers: Record<string, string> };
    setFeedURL(feed?: { url: string; headers: Record<string, string> }) {
      this.feed = feed;
    }
    checkForUpdates() {
      download = (async () => {
        const status = await fetch(this.feed!.url, { headers: this.feed!.headers });
        expect(status.status).toBe(200);
        servedUrl = (await status.json()).url;
        await expect(competingWriter()).rejects.toThrow("lease is busy");
        expect(
          createHash("sha512")
            .update(Buffer.from(await (await fetch(servedUrl!)).arrayBuffer()))
            .digest("hex"),
        ).toBe(f.archive.sha512);
        this.emit("update-downloaded");
      })().catch((error) => {
        this.emit("error");
        throw error;
      });
      void download.catch(() => {});
    }
  }
  const updater = new ReadNative();
  try {
    await withInstalledVersionArchiveLease(
      { deploymentRoot, deploymentIdentity, operation: { kind: "read", token }, assertCurrent },
      async (lease) => {
        await downloadNativeSquirrelUpdate({
          updater,
          archive: f.archive,
          assertDurableHandoffReady: async () => {},
          recordNativeCommit: async () => {},
          onReaderOpened: (closed) => lease.trackReader(closed),
        });
        expect(updater.events).not.toContain("quit");
      },
    );
    await download;
    await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fetch(servedUrl!)).rejects.toThrow();
    await competingWriter();
    expect(requestDownloadedSquirrelInstall(updater).state).toBe("handoff-requested");
    expect(updater.events).toEqual(["quit"]);
  } finally {
    await f.clean();
  }
});
