import { chmod, lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { startRendererRequestSocket } from "./renderer-request-socket.js";

const dirs: string[] = [];
const disposers: Array<() => void> = [];
const digest = "a".repeat(64);
const socketName = "renderer-request-v1.sock";

async function fixture() {
  // Keep the test socket under macOS's 104-byte UNIX path limit.
  const root = await mkdtemp(path.join(await realpath("/tmp"), "nr-"));
  dirs.push(root);
  return { root, socket: path.join(root, socketName) };
}

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  await Promise.all(dirs.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function send(socket: string, command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = connect(socket, () => client.end(command));
    let reply = "";
    client.setEncoding("utf8");
    client.on("data", (data) => (reply += data));
    client.once("end", () => resolve(reply));
    client.once("error", reject);
  });
}

it.skipIf(process.platform === "win32")(
  "binds an owner-only socket and forwards exactly one digest after a valid frame",
  async () => {
    const f = await fixture();
    const handler = vi.fn(async (_digest: string) => undefined);
    disposers.push(await startRendererRequestSocket(f.root, handler));

    expect((await lstat(f.socket)).mode & 0o777).toBe(0o600);
    expect(await send(f.socket, "../payload.zip\n")).toBe("rejected\n");
    expect(await send(f.socket, digest.toUpperCase() + "\n")).toBe("rejected\n");
    expect(handler).not.toHaveBeenCalled();
    expect(await send(f.socket, digest + "\n")).toBe("accepted\n");
    expect(handler).toHaveBeenCalledExactlyOnceWith(digest);
  },
);

it.skipIf(process.platform === "win32")(
  "rejects a second request while the first is being verified",
  async () => {
    const f = await fixture();
    let settle!: () => void;
    const verification = new Promise<void>((resolve) => (settle = resolve));
    const handler = vi.fn(() => verification);
    disposers.push(await startRendererRequestSocket(f.root, handler));

    const first = send(f.socket, digest + "\n");
    try {
      await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
      expect(await send(f.socket, "b".repeat(64) + "\n")).toBe("rejected\n");
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      settle();
    }
    expect(await first).toBe("accepted\n");
  },
);

it.skipIf(process.platform === "win32")(
  "reports rejection without exposing verifier details",
  async () => {
    const f = await fixture();
    disposers.push(
      await startRendererRequestSocket(f.root, async () => {
        throw Error("Internal path or updater details");
      }),
    );
    expect(await send(f.socket, digest + "\n")).toBe("rejected\n");
  },
);

it.skipIf(process.platform === "win32")(
  "refuses a non-private directory and does not replace a non-socket entry",
  async () => {
    const f = await fixture();
    const handler = vi.fn();
    await chmod(f.root, 0o755);
    await expect(startRendererRequestSocket(f.root, handler)).rejects.toThrow(/Untrusted/);

    await chmod(f.root, 0o700);
    await writeFile(f.socket, "do not remove", { mode: 0o600 });
    await expect(startRendererRequestSocket(f.root, handler)).rejects.toThrow(/Untrusted/);
    expect((await lstat(f.socket)).isFile()).toBe(true);
    expect(handler).not.toHaveBeenCalled();
  },
);
