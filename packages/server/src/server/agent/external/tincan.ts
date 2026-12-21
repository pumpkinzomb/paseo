import { findExecutableWithoutProbing } from "../../../executable-resolution/executable-resolution.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { homedir } from "node:os";
import type { Receipt } from "./transports.js";
import type { Target } from "./registry.js";

export function relayFor(target: Pick<Target, "provider" | "address">) {
  if (target.provider === "dot" && target.address === "tincan:dot-web") return "dot-web";
  if (target.provider === "duet" && target.address === "tincan:duet-web") return "duet-web";
}
type Peer = NonNullable<ReturnType<typeof relayFor>>;
// Tincan FormatResult is text, not JSON. Unknown output is never a reason to resend.
export function parseReceipt(peer: Peer, text: string, previous?: string): Receipt {
  const reply = /^(dot-web|duet-web) replied \(([^)\n]+)\):\r?\n([\s\S]+)/.exec(text);
  if (reply?.[1] === peer) return { state: "answered", reply: reply[3].trim().slice(0, 8000) };
  const pending =
    /^Request ([\w-]+): /.exec(text) ??
    /^No reply yet from (?:dot-web|duet-web)\. Request id ([\w-]+) /.exec(text);
  if (
    pending &&
    (!previous || previous === pending[1]) &&
    (!text.startsWith("No reply") || text.startsWith("No reply yet from " + peer + "."))
  )
    return { state: "accepted", turn: pending[1], reply: text.slice(0, 1000) };
  return { state: previous ? "accepted" : "unknown", turn: previous, reply: text.slice(0, 1000) };
}

export async function viaTincan(
  peer: Peer,
  message: string,
  turn: string,
  active: () => Promise<boolean>,
): Promise<Receipt> {
  const command = await findExecutableWithoutProbing("tincan", {
    cwd: homedir(),
    path: process.env.PATH,
  });
  if (!command)
    return {
      state: turn ? "accepted" : "failed",
      turn,
      reply: turn
        ? "Tincan unavailable. Check again after reconnecting."
        : "Not sent. Tincan is not installed on the coordinator host PATH.",
    };
  const client = new Client({ name: "neko-coordinator", version: "1.0" });
  const transport = new StdioClientTransport({
    command,
    args: ["mcp", "--no-project"],
    cwd: homedir(),
    stderr: "ignore",
  });
  try {
    try {
      await client.connect(transport, { timeout: 5000 });
    } catch {
      return {
        state: turn ? "accepted" : "failed",
        turn,
        reply: turn
          ? "Tincan unavailable. Check the existing request after reconnecting."
          : "Not sent. Check the coordinator host's tincan executable and relay configuration.",
      };
    }
    if (!(await active())) throw Error("Coordinator changed");
    const r = await client.callTool(
      turn
        ? { name: "get_reply", arguments: { request_id: turn, wait_seconds: 1 } }
        : { name: "ask", arguments: { to: peer, message, wait_seconds: 1 } },
      undefined,
      { timeout: 15000 },
    );
    const first = Array.isArray(r.content) ? r.content[0] : undefined;
    if (r.isError || first?.type !== "text" || typeof first.text !== "string")
      throw Error("Relay result unavailable");
    return parseReceipt(peer, first.text, turn || undefined);
  } finally {
    await client.close().catch(() => {});
  }
}
