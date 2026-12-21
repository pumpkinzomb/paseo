import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

import type { CodexAppServerClient } from "../providers/codex/app-server-transport.js";
import type { Target, Letter } from "./registry.js";
type Rpc = Pick<CodexAppServerClient, "request">;
export interface Receipt {
  state: Letter["state"];
  turn?: string;
  reply?: string;
}
const turn = z.object({
  id: z.string(),
  status: z.string(),
  items: z.array(z.object({ type: z.string(), text: z.string().optional() })).default([]),
});
const threadInfo = z.object({
  thread: z.object({
    id: z.string(),
    status: z.object({ type: z.string() }),
    turns: z.array(turn).default([]),
  }),
});
async function selectedThread(rpc: Rpc, threadId: string, existing?: string) {
  let { thread } = threadInfo.parse(
    await rpc.request("thread/read", { threadId, includeTurns: false }, 8000),
  );
  if (thread.id !== threadId) throw Error("Thread changed");
  if (!existing && thread.status.type === "notLoaded") {
    const resumed = threadInfo.parse(
      await rpc.request("thread/resume", { threadId, excludeTurns: true }, 15000),
    );
    if (resumed.thread.id !== threadId || resumed.thread.status.type !== "idle") return null;
    thread = resumed.thread;
  }
  return thread;
}
export async function codexMessage(
  rpc: Rpc,
  threadId: string,
  text: string,
  existing?: string,
): Promise<Receipt> {
  const thread = await selectedThread(rpc, threadId, existing);
  if (!thread) return { state: "failed" };
  if (existing || thread.status.type === "active") {
    const page = await rpc.request(
      "thread/turns/list",
      {
        threadId,
        sortDirection: "desc",
        limit: existing ? 12 : 1,
        itemsView: existing ? "full" : "notLoaded",
      },
      8000,
    );
    thread.turns = z
      .object({ data: z.array(turn) })
      .parse(page)
      .data.toReversed();
  }
  if (existing) {
    const found = thread.turns.find((t) => t.id === existing);
    if (!found || found.status === "inProgress") return { state: "accepted", turn: existing };
    if (found.status !== "completed") return { state: "failed", turn: existing };
    const reply = found.items.findLast((i) => i.type === "agentMessage")?.text;
    return { state: reply ? "answered" : "closed", turn: existing, reply: reply?.slice(0, 8000) };
  }
  const input = [{ type: "text", text, text_elements: [] }];
  const current = thread.turns.at(-1);
  if (thread.status.type === "active" && current?.status === "inProgress") {
    const result = await rpc.request(
      "turn/steer",
      { threadId, expectedTurnId: current.id, input },
      8000,
    );
    const { turnId } = z.object({ turnId: z.literal(current.id) }).parse(result);
    return { state: "accepted", turn: turnId };
  }
  if (thread.status.type !== "idle" || current?.status === "inProgress") return { state: "failed" };
  const result = await rpc.request("turn/start", { threadId, input }, 8000);
  return {
    state: "accepted",
    turn: z.object({ turn: z.object({ id: z.string().min(1) }) }).parse(result).turn.id,
  };
}
import { WebSocket, type RawData } from "ws";
import { join } from "node:path";
import { homedir } from "node:os";
import { once } from "node:events";
import type { Logger } from "pino";

export async function viaCodex(
  _logger: Logger,
  id: string,
  text: string,
  existing?: string,
  path = join(
    process.env.CODEX_HOME || join(homedir(), ".codex"),
    "app-server-control",
    "app-server-control.sock",
  ),
): Promise<Receipt> {
  let attempted = false;
  try {
    return await withCodexRpc(async (request) => {
      return codexMessage(
        {
          request: (method, params, timeout) => {
            if (method.startsWith("turn/")) attempted = true;
            return request(method, params, timeout);
          },
        },
        id,
        text,
        existing,
      );
    }, path);
  } catch {
    if (existing) throw Error("Status unavailable");
    return { state: attempted ? "unknown" : "failed" };
  }
}
const defaultSocket = () =>
  join(
    process.env.CODEX_HOME || join(homedir(), ".codex"),
    "app-server-control",
    "app-server-control.sock",
  );
let starting: Promise<void> | undefined;
async function startLocalServer() {
  const { access, constants } = await import("node:fs/promises");
  const home = homedir();
  for (const cli of [
    join(home, ".local/bin/codex"),
    join(home, ".codex/packages/standalone/current/bin/codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ]) {
    if (
      !(await access(cli, constants.X_OK).then(
        () => true,
        () => false,
      ))
    )
      continue;
    await promisify(execFile)(cli, ["app-server", "daemon", "start"], {
      cwd: home,
      timeout: 45000,
      maxBuffer: 65536,
    });
    return;
  }
  throw Error("Install Codex CLI to connect local sessions");
}
export async function recoverConnection<T>(open: () => Promise<T>, start = startLocalServer) {
  try {
    return await open();
  } catch (err) {
    if (!["ENOENT", "ECONNREFUSED"].includes((err as NodeJS.ErrnoException)?.code ?? "")) throw err;
    starting ??= start().finally(() => {
      starting = undefined;
    });
    await starting;
    return open();
  }
}
export async function withCodexRpc<T>(
  run: (request: Rpc["request"]) => Promise<T>,
  path = join(
    process.env.CODEX_HOME || join(homedir(), ".codex"),
    "app-server-control",
    "app-server-control.sock",
  ),
): Promise<T> {
  // Retry only opening the socket. Never replay a callback that may have sent a turn.
  const connect = async () => {
    const socket = new WebSocket("ws+unix://" + path + ":/", {
      handshakeTimeout: 4000,
      maxPayload: 64 * 1024 * 1024,
    });
    socket.on("error", () => {});
    try {
      await once(socket, "open");
      return socket;
    } catch (error) {
      socket.terminate();
      throw error;
    }
  };
  const socket =
    path === defaultSocket() && process.platform !== "win32"
      ? await recoverConnection(connect)
      : await connect();
  let seq = 0;
  const request = (method: string, params: unknown, timeout = 6000): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const requestId = ++seq;
      const timer = setTimeout(fail, timeout);
      function clean() {
        clearTimeout(timer);
        socket.off("message", receive);
        socket.off("close", fail);
      }
      function fail() {
        clean();
        reject(Error("Codex request unavailable"));
      }
      function receive(data: RawData) {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.id !== requestId || msg.method) return;
          clean();
          if (msg.error) reject(Error("Codex request rejected"));
          else resolve(msg.result);
        } catch {
          fail();
        }
      }
      socket.on("message", receive);
      socket.once("close", fail);
      socket.send(JSON.stringify({ id: requestId, method, params }), (err) => {
        if (err) fail();
      });
    });

  try {
    await request("initialize", {
      clientInfo: { name: "neko_coordinator", title: "Neko Agent", version: "1.0.0" },
    });
    socket.send(JSON.stringify({ method: "initialized", params: {} }));
    return await run(request);
  } finally {
    socket.terminate();
  }
}
// A fixed script receives the three strings as data, never as AppleScript source.
const mailScript = `on run argv
 set src to item 1 of argv
 set dest to item 2 of argv
 set bodyText to item 3 of argv
 set subjectText to item 4 of argv
 tell application "Mail"
  set foundAccount to false
  repeat with acct in accounts
   if enabled of acct and (email addresses of acct contains src) then set foundAccount to true
  end repeat
  if not foundAccount then return "unavailable"
  set outgoing to make new outgoing message with properties {visible:false, subject:subjectText, content:bodyText, sender:src}
  tell outgoing to make new to recipient at end of to recipients with properties {address:dest}
  if send outgoing then return "queued"
 end tell
 return "unknown"
end run`;
export async function viaDot(t: Target, id: string, text: string): Promise<Receipt> {
  if (process.platform !== "darwin") return { state: "manual" };
  const { stdout } = await promisify(execFile)(
    "/usr/bin/osascript",
    ["-e", mailScript, "--", t.sender, t.address, text, "Neko Agent " + id],
    { timeout: 20000 },
  );
  if (stdout.trim() === "unavailable") return { state: "manual" };
  return { state: stdout.trim() === "queued" ? "accepted" : "unknown" };
}
