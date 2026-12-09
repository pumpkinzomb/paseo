import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { requestUiUpdate } from "./update-ui.js";

const digest = "c".repeat(64);
const timeout = { ackMs: 100, verifyMs: 150, pollMs: 5 };
let directory: string;
let server: Server | undefined;

async function record(renderer: string, trial: unknown = null) {
  await writeFile(
    path.join(directory, "renderer-generation-v1.json"),
    JSON.stringify({ schemaVersion: 1, active: { renderer }, trial }),
    { mode: 0o600 },
  );
}

async function mockUpdater(respond: (frame: string) => Promise<string | undefined>) {
  const endpoint = path.join(directory, "renderer-request-v1.sock");
  const handler = vi.fn(respond);
  server = createServer({ allowHalfOpen: true }, (socket) => {
    let frame = "";
    socket.setEncoding("utf8");
    socket.on("data", (text: string) => {
      frame += text;
    });
    socket.on("end", () => void handler(frame).then((reply) => socket.end(reply)));
  });
  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject);
    server!.listen(endpoint, resolve);
  });
  await chmod(endpoint, 0o600);
  return handler;
}

describe.skipIf(process.platform === "win32")("signed UI update CLI", () => {
  beforeEach(async () => {
    directory = await realpath(await mkdtemp(path.join(tmpdir(), "neko-ui-")));
    await chmod(directory, 0o700);
  });
  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    await rm(directory, { recursive: true, force: true });
  });

  test("sends only the digest and confirms promotion even if the desktop exits before ack", async () => {
    const handler = await mockUpdater(async () => {
      await record(digest);
      return undefined;
    });
    await requestUiUpdate(digest, directory, timeout);
    expect(handler).toHaveBeenCalledExactlyOnceWith(digest + "\n");
  });

  test("an accepted request while the renderer is only a trial does not claim success", async () => {
    await mockUpdater(async () => {
      await record(digest, { renderer: digest });
      return "accepted\n";
    });
    await expect(requestUiUpdate(digest, directory, timeout)).rejects.toThrow(
      "completion was not verified",
    );
  });

  test("reports rejection without treating a different generation as success", async () => {
    await record("a".repeat(64));
    await mockUpdater(async () => "rejected\n");
    await expect(requestUiUpdate(digest, directory, timeout)).rejects.toThrow("rejected");
  });

  test("the active exact digest is idempotent and an invalid digest never connects", async () => {
    await record(digest);
    await expect(requestUiUpdate(digest, directory, timeout)).resolves.toBeUndefined();
    await expect(requestUiUpdate("untrusted", directory, timeout)).rejects.toThrow(
      "64-character renderer digest",
    );
  });

  test("does not use a directory accessible to other accounts", async () => {
    await chmod(directory, 0o755);
    await expect(requestUiUpdate(digest, directory, timeout)).rejects.toThrow("not available");
  });
});
