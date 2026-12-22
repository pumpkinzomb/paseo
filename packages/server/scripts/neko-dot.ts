// Dedicated private-tunnel endpoint. Never mount this on the general daemon API.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { dotRpc } from "../src/server/agent/external/dot-events.js";
const root = process.argv[2];
if (!root) throw Error("Supply the Neko daemon home directory");
const home = resolve(root);
process.umask(0o077);
const dir = join(home, "external-agents-v1");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = join(dir, "dot-pair");
if (!existsSync(file))
  writeFileSync(file, randomBytes(16).toString("hex"), { mode: 0o600, flag: "wx" });
const pair = readFileSync(file, "utf8").trim();
if (!/^[0-9a-f]{32}$/.test(pair)) throw Error("Invalid pairing code");
const server = createServer(async (req, res) => {
  if (
    req.method !== "POST" ||
    req.url !== "/mcp" ||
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
server.listen(18761, "127.0.0.1", () =>
  console.log("Neko Dot MCP on 127.0.0.1:18761/mcp. Private tunnel only. Pair file:", file),
);
