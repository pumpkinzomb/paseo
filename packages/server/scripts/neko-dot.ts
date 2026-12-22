import { resolve } from "node:path";
import { openDot } from "../src/server/agent/external/dot-link.js";
const root = process.argv[2];
if (!root) throw Error("Supply the Neko daemon home directory");
process.umask(0o077);
await openDot(resolve(root), 18761, "/mcp");
console.log("Neko Dot MCP on 127.0.0.1:18761/mcp. Private tunnel only.");
