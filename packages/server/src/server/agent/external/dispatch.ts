import {
  personalMethods,
  personalConnections,
  isPersonalProvider,
  supportedMethod,
} from "@getpaseo/protocol/personal-chat";
import { personalPreference } from "@getpaseo/protocol/personal-preferences";
import { dotRoute } from "./dot-events.js";
import { relayFor, viaTincan } from "./tincan.js";
import {
  nativeList,
  directChats,
  codexChoices,
  conversationAction,
  type ConversationContext,
} from "./conversations.js";
import { mkdir } from "node:fs/promises";
import { folder } from "./registry.js";
import type { Logger } from "pino";
import { z } from "zod";
import { type Target, type Letter, snapshot, transact, wake } from "./registry.js";
import { viaCodex, viaDot, type Receipt } from "./transports.js";
export const externalInput = {
  action: z.enum([
    "list",

    "send",
    "check",
    "conversations",
    "read",
    "message",
    "connect_native",
    "disconnect_native",
  ]),
  transport: z.enum([...personalMethods, "preferred", "dot-cli"]).optional(),
  nativeApp: z.enum(["dot", "duet", "chatgpt", "claude"]).optional(),
  conversationId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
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
    if (!relayFor(dest) && ["duet", "claude-chat"].includes(dest.provider)) state = "manual";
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
function requireContext(ctx?: ConversationContext): asserts ctx is ConversationContext {
  if (!ctx) throw Error("Coordinator workspace unavailable");
}
async function listRoutes(
  home: string,
  context: ConversationContext | undefined,
  active: () => Promise<boolean>,
) {
  const [tabs, native, codex] = await Promise.all([
    directChats(context),
    nativeList(context),
    context
      ? codexChoices(context.codexSocket).then(
          (rows) => ({ available: true, count: rows.length }),
          () => ({ available: false }),
        )
      : undefined,
  ]);
  if (!(await active())) throw Error("Coordinator changed");
  const { targets, messages } = transact(home, (db) => snapshot(home, db));
  return {
    ...tabs,
    personalConnections,
    dotEvents: (await dotRoute(home)) ? "subscribed" : "not_connected",
    codex,
    native,
    guidance:
      "targets are saved routes only. codex counts recent sessions including inactive ones. Use conversations for IDs. direct lists open shared Dot/Duet pages, not proof of login. Use message with an exact, user-identified conversationId. For personal Dot or Duet on Mac use external_agent read with nativeApp dot or duet and transport preferred. Use the returned transport and conversationId for follow-ups. Only use a different supported method on explicit request. For CLI confirm the primary Dot and use one plain line up to 100 characters within two minutes. For native keep the personal app in the background. Send only by explicit message with a stable requestId, then verify by read. Never retry uncertain delivery or switch routes automatically. Use a paired mcp-events route only if requested or no native connection is available. This includes only Neko exchanges, not earlier DMs. accepted is webhook acceptance only. Read to verify answered. Never switch destinations automatically. Never infer a recipient from a title or retry an unconfirmed send.",
    targets: targets.map((item) => ({
      id: item.id,
      name: item.name,
      provider: item.provider,
      relay: relayFor(item),
    })),
    recent: messages.map(({ id, target, state }) => ({ id, target, state })),
  };
}
async function resolveTransport(home: string, input: Args): Promise<Args> {
  const { transport, nativeApp: provider, action } = input;
  if (!transport) return input; // Preserve legacy native calls without a transport.
  if (!isPersonalProvider(provider) || !["read", "message"].includes(action))
    throw Error("Personal transport requires read or message with a supported nativeApp");
  if (transport === "dot-cli" && provider !== "dot") throw Error("dot-cli requires nativeApp dot");
  if (transport === "preferred" && action !== "read")
    throw Error("Read first and send with the returned transport");
  const explicit = transport === "dot-cli" ? "cli" : transport;
  const method = explicit === "preferred" ? await personalPreference(home, { provider }) : explicit;
  if (!supportedMethod(provider, method))
    throw Error("Unsupported personal connection for " + provider);
  return { ...input, transport: transport === "dot-cli" ? transport : method };
}
export async function externalAgent(
  home: string,
  input: Args,
  logger: Logger,
  active: () => Promise<boolean>,
  transport: { codex: typeof viaCodex; dot: typeof viaDot; tincan?: typeof viaTincan } = {
    codex: viaCodex,
    dot: viaDot,
  },
  context?: ConversationContext,
) {
  if (!(await active())) throw Error("Requires an active lead or coordinator");
  input = await resolveTransport(home, input);
  await mkdir(folder(home), { mode: 0o700, recursive: true });
  if (
    ["conversations", "read", "message", "connect_native", "disconnect_native"].includes(
      input.action,
    )
  ) {
    requireContext(context);
    return conversationAction(home, context, input, active);
  }
  if (input.action === "list") {
    return listRoutes(home, context, active);
  }
  const id = input.requestId;
  if (!id) throw Error("Missing requestId");
  if (!(await active())) throw Error("Coordinator changed");
  const fresh = enqueue(home, id, input);
  const { msg, target } = lookup(home, id);
  if (fresh && msg.state === "queued") await wake(home, target.id);
  const peer = relayFor(target);
  const checking =
    input.action === "check" &&
    (peer || target.provider === "codex") &&
    msg.state === "accepted" &&
    msg.turn;
  if ((fresh && msg.state === "sending") || checking) {
    try {
      if (!(await active())) throw Error("Coordinator changed");
      const deliver = () => {
        if (peer) return (transport.tincan ?? viaTincan)(peer, msg.text, msg.turn, active);
        if (target.provider === "codex")
          return transport.codex(logger, target.address, msg.text, msg.turn || undefined);
        return transport.dot(target, id, msg.text);
      };
      const result = await deliver();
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
