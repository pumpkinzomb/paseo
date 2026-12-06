import { createConnection } from "node:net";

export async function assertRegisteredPortVacant(listen: string) {
  const url = new URL(`http://${listen}`);
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: Number(url.port),
    });
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      reject(Error("The registered Neko Agent port is already in use"));
    });
    socket.once("timeout", () => {
      socket.destroy();
      reject(Error("Could not confirm that the registered Neko Agent port is free"));
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") resolve();
      else reject(error);
    });
  });
}
