import { mkdir } from "node:fs/promises";
import { folder } from "./registry.js";
import type { Logger } from "pino";
import { z } from "zod";
import { type Target, type Letter, snapshot, transact, wake } from "./registry.js";
import { viaCodex, viaDot, type Receipt } from "./transports.js";
export const externalInput = {
  action: z.enum(["list", "send", "check"]),
  target: z.string().uuid().optional(),
  requestId: z
    .string()
    .uuid()
    .optional()
    .describe("Generate once per instruction. Reuse on retry, also for check."),
  text: z.string().trim().min(1).max(8000).optional(),
};
type Args = z.infer<z.ZodObject<typeof externalInput>>;
type Message = Letter & { turn: string };
function lookup(home: string, id: string) {
  return transact(home, (db) => {
    const msg = db.prepare("SELECT * FROM messages WHERE id=?").get(id) as unknown as
      | Message
      | undefined;
    if (!msg) throw Error("Unknown external request");
    const target = db
      .prepare("SELECT * FROM targets WHERE id=?")
      .get(msg.target) as unknown as Target;
    return { msg, target };
  });
}
function reserve(home: string, id: string, target: string, text: string) {
  return transact(home, (db) => {
    const dest = db.prepare("SELECT * FROM targets WHERE id=?").get(target) as unknown as
      | Target
      | undefined;
    if (!dest) throw Error("Select a registered target");
    const prior = db.prepare("SELECT * FROM messages WHERE id=?").get(id);
    if (prior) {
      if (prior.target !== target || prior.text !== text) throw Error("Request id already used");
      return false;
    }
    const now = Date.now();
    const busy = db
      .prepare(
        "SELECT id FROM messages WHERE target=? AND (state IN ('queued','sending','unknown','accepted','manual') OR (text=? AND created>?)) LIMIT 1",
      )
      .get(target, text, now - 60000);
    if (busy) throw Error("Check existing request first: " + String(busy.id));
    if (
      Number(
        db.prepare("SELECT count(*) AS total FROM messages WHERE created>?").get(now - 60000)
          ?.total,
      ) >= 6
    )
      throw Error("External agent rate limit. Stop and report.");
    let state = "sending";
    if (dest.provider === "claude-code") state = "queued";
    if (["duet", "claude-chat"].includes(dest.provider)) state = "manual";
    db.prepare(
      "INSERT INTO messages(id,target,text,state,created,request) VALUES(?,?,?,?,?,?)",
    ).run(id, target, text, state, now, id);
    db.prepare(
      "DELETE FROM messages WHERE created<? AND state IN ('closed','failed','answered')",
    ).run(now - 30 * 86400000);
    return true;
  });
}
function finish(home: string, m: Message, result: Receipt) {
  transact(home, (db) =>
    db
      .prepare("UPDATE messages SET state=?,turn=?,reply=? WHERE id=? AND state=?")
      .run(result.state, result.turn ?? "", result.reply ?? "", m.id, m.state),
  );
}
export async function externalAgent(
  home: string,
  input: Args,
  logger: Logger,
  active: () => Promise<boolean>,
  transport = { codex: viaCodex, dot: viaDot },
) {
  if (!(await active())) throw Error("Requires the active coordinator");
  await mkdir(folder(home), { mode: 0o700, recursive: true });
  if (input.action === "list") {
    const { targets, messages } = transact(home, (db) => snapshot(home, db));
    return {
      targets: targets.map(({ id, name, provider }) => ({ id, name, provider })),
      recent: messages.map(({ id, target, state }) => ({ id, target, state })),
    };
  }
  const id = input.requestId;
  if (!id) throw Error("Missing requestId");
  if (!(await active())) throw Error("Coordinator changed");
  const fresh = enqueue(home, id, input);
  const { msg, target } = lookup(home, id);
  if (fresh && msg.state === "queued") await wake(home, target.id);
  const checking =
    input.action === "check" && target.provider === "codex" && msg.state === "accepted" && msg.turn;
  if ((fresh && msg.state === "sending") || checking) {
    try {
      if (!(await active())) throw Error("Coordinator changed");
      const result =
        target.provider === "codex"
          ? await transport.codex(logger, target.address, msg.text, msg.turn || undefined)
          : await transport.dot(target, id, msg.text);
      finish(home, msg, result);
    } catch {
      if (fresh) finish(home, msg, { state: "unknown" });
    }
  }
  if (!(await active())) throw Error("Coordinator changed");
  return report(home, id, target);
}
function report(home: string, id: string, target: Target) {
  const { msg: current } = lookup(home, id);
  return {
    requestId: id,
    provider: target.provider,
    state: current.state,
    untrustedReply: current.reply || undefined,
    ...((target.provider === "duet" || target.provider === "claude-chat") &&
    current.state === "manual"
      ? { conversationUrl: target.address, manualHandoff: true }
      : {}),
  };
}

function enqueue(home: string, id: string, input: Args) {
  let fresh = false;
  if (input.action === "send") {
    if (!input.target || !input.text) throw Error("Missing target or text");
    fresh = reserve(home, id, input.target, input.text);
  }
  return fresh;
}
