// Dedicated private-tunnel endpoint. Never mount this on the general daemon API.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

import { join } from "node:path";
import { dotRpc, storeDot } from "./dot-events.js";

import { rm, mkdir, readFile, writeFile, stat } from "node:fs/promises";
export { dotRoute } from "./dot-events.js";
export async function clearDot(home: string) {
  const dir = join(home, "external-agents-v1");
  if (
    (
      await stat(join(dir, "dot-events.sqlite")).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
        return null;
      })
    )?.isFile()
  )
    storeDot(home, (db) => db.exec("DELETE FROM subscription"));
  await rm(join(dir, "dot-pair"), { force: true });
}
export async function openDot(
  home: string,
  port = 0,
  route = "/mcp/" + randomBytes(24).toString("hex"),
) {
  const dir = join(home, "external-agents-v1");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "dot-pair");
  await writeFile(file, randomBytes(16).toString("hex"), { mode: 0o600, flag: "wx" }).catch(
    (e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST") throw e;
    },
  );
  const pair = (await readFile(file, "utf8")).trim();
  if (!/^[0-9a-f]{32}$/.test(pair)) throw Error("Invalid pairing code");
  const server = createServer(async (req, res) => {
    if (
      req.method !== "POST" ||
      req.url !== route ||
      req.headers.origin ||
      !req.headers["content-type"]?.startsWith("application/json")
    ) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    let id: unknown = null;
    let method = "";
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 65536) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(part);
      }
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") throw Error("Bad request");
      method = msg.method;
      if (method.startsWith("notifications/")) {
        res.writeHead(202).end();
        return;
      }
      if (typeof msg.id !== "string" && typeof msg.id !== "number") throw Error("Bad ID");
      id = msg.id;
      const result = await dotRpc(home, pair, method, msg.params);
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    } catch (error) {
      const missing = error instanceof Error && error.message === "Method not found";
      const failed = method === "events/subscribe";
      const detail = failed
        ? {
            code: -32015,
            message: "Callback or pairing failed",
            data: { reason: "challenge_failed" },
          }
        : {
            code: missing ? -32601 : -32602,
            message: missing ? "Unknown method" : "Invalid request",
          };
      res.end(JSON.stringify({ jsonrpc: "2.0", id, error: detail }));
    }
  });
  server.requestTimeout = 15000;

  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", ok);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("Cannot bind Dot endpoint");
  return {
    url: "http://127.0.0.1:" + addr.port + route,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
