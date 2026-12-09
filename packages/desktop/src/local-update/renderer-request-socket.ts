import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import path from "node:path";
import { maintenancePrivateDirectory } from "./installed-maintenance.js";

const filename = "renderer-request-v1.sock";
const requestLength = 65; // Exact SHA-256 hex digest and newline.
const readTimeoutMs = 2_000;
const maxConnections = 4;

/** Only called by the local installed app while it holds the single-instance lock. */
export async function startRendererRequestSocket(
  privateRoot: string,
  requestRendererOnly: (digest: string) => Promise<void>,
): Promise<() => void> {
  await maintenancePrivateDirectory(privateRoot);
  const socketPath = path.join(privateRoot, filename);
  // macOS sockaddr_un.sun_path has 104 bytes, including its terminating NUL.
  if (Buffer.byteLength(socketPath) >= 104) throw Error("Renderer request socket path too long");
  const before = await lstat(socketPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (before) {
    if (!before.isSocket() || before.uid !== process.getuid?.())
      throw Error("Untrusted renderer request socket");
    // A crashed single-instance owner can leave a socket inode behind.
    await unlink(socketPath);
  }
  const connections = new Set<Socket>();
  let pending = false;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => socket.destroy());
    if (connections.size >= maxConnections) {
      socket.destroy();
      return;
    }
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    const reply = (status: "accepted" | "rejected") => socket.end(status + "\n");
    // Use a wall-clock deadline so a slow client cannot keep sending tiny chunks.
    const deadline = setTimeout(() => socket.destroy(), readTimeoutMs);
    deadline.unref();
    socket.once("close", () => clearTimeout(deadline));
    let data = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      if (data.length + chunk.length > requestLength) {
        socket.destroy();
        return;
      }
      data = Buffer.concat([data, chunk]);
    });
    socket.once("end", () => {
      clearTimeout(deadline);
      const command = data.toString("latin1");
      if (!/^[a-f0-9]{64}\n$/.test(command) || pending) {
        reply("rejected");
        return;
      }
      pending = true;
      void Promise.resolve()
        .then(() => requestRendererOnly(command.slice(0, 64)))
        .then(
          () => reply("accepted"),
          () => reply("rejected"),
        )
        .finally(() => {
          pending = false;
        });
    });
  });
  const dispose = () => {
    server.close();
    for (const socket of connections) socket.destroy();
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    server.on("error", dispose);
    // The parent is already owner-only, including the initial bind before chmod.
    await chmod(socketPath, 0o600);
    server.unref();
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
