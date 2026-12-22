import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { request } from "node:https";
import { resolve4 } from "node:dns/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stat } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { z } from "zod";

const eventName = "neko.request";
const token = () => randomBytes(24).toString("hex");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const pathFor = (home: string) => join(home, "external-agents-v1", "dot-events.sqlite");
export function storeDot<T>(home: string, fn: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(pathFor(home));
  try {
    db.exec(`PRAGMA busy_timeout=2000;
 CREATE TABLE IF NOT EXISTS subscription(id TEXT PRIMARY KEY,url TEXT,secret TEXT,expires INTEGER,verified INTEGER);
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,sub TEXT,prompt TEXT,state TEXT,reply TEXT,created INTEGER);
 BEGIN IMMEDIATE;`);
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
const subscription = z.object({
  id: z.string(),
  url: z.string(),
  secret: z.string(),
  expires: z.number(),
  verified: z.number(),
});
type Subscription = z.infer<typeof subscription>;
function current(home: string) {
  return storeDot(home, (db) =>
    subscription
      .optional()
      .parse(db.prepare("SELECT * FROM subscription WHERE expires>?").get(Date.now())),
  );
}
export async function dotRoute(home: string) {
  if (!(await stat(pathFor(home)).catch(() => null))?.isFile()) return undefined;
  const sub = current(home);
  return sub
    ? { address: sub.id, title: "Dot · Neko MCP", provider: "dot" as const, events: true as const }
    : undefined;
}
export function callback(raw: string) {
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !/(^|\.)(openai|chatgpt)\.com$/.test(url.hostname)
  )
    throw Error("Unexpected callback");
  return url;
}
function allowed192(b: number, c: number) {
  return ![0, 168].includes(b) && !(b === 88 && c === 99);
}
export function publicIP(ip: string) {
  if (!isIPv4(ip)) return false;
  const [a, b, c] = ip.split(".").map(Number);
  if (a === 192) return allowed192(b, c);
  return !(
    [0, 10, 127].includes(a) ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}
type Delivery = (sub: Subscription, id: string, payload: object) => Promise<string>;
export const deliver: Delivery = async (sub, id, payload) => {
  const url = callback(sub.url);
  const ips = await resolve4(url.hostname);
  if (!ips.length || !ips.every(publicIP)) throw Error("Invalid callback address");
  const body = JSON.stringify(payload);
  const time = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", Buffer.from(sub.secret.slice(6), "base64"))
    .update(id + "." + time + "." + body)
    .digest("base64");
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: "POST",
        agent: false,
        family: 4,
        lookup: (_host, _options, done) => done(null, ips[0], 4),
        signal: AbortSignal.timeout(9000),
        headers: {
          "Content-Type": "application/json",
          "webhook-id": id,
          "webhook-timestamp": time,
          "webhook-signature": "v1," + signature,
          "X-MCP-Subscription-Id": sub.id,
        },
      },
      (res) => {
        let output = "";
        res.on("data", (chunk) => {
          output += chunk;
          if (output.length > 8192) res.destroy(Error("Oversized response"));
        });
        res.on("error", reject);
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve(output);
          else reject(Error("Delivery rejected"));
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
};
export async function dotAction(
  home: string,
  address: string,
  active: () => Promise<boolean>,
  text?: string,
  id?: string,
  post: Delivery = deliver,
) {
  if (!(await active())) throw Error("Coordinator changed");
  const sub = current(home);
  if (!sub || sub.id !== address) throw Error("Dot subscription changed");
  if (!text)
    return {
      state: "read",
      messages: storeDot(home, (db) =>
        db
          .prepare(
            "SELECT id,prompt,state,reply,created FROM jobs WHERE sub=? ORDER BY created DESC LIMIT 10",
          )
          .all(address)
          .reverse(),
      ),
    };
  if (!id) throw Error("Missing request ID");
  const created = Date.now();
  storeDot(home, (db) => {
    db.prepare("DELETE FROM jobs WHERE created<?").run(created - 7 * 86400000);
    db.prepare("INSERT INTO jobs VALUES(?,?,?,'pending',NULL,?)").run(id, address, text, created);
  });
  try {
    if (!(await active()) || current(home)?.id !== address) throw Error("Subscription changed");
    await post(sub, id, {
      eventId: id,
      name: eventName,
      timestamp: new Date(created).toISOString(),
      cursor: null,
      data: { request_id: id },
    });
    return { state: "accepted" };
  } catch {
    storeDot(home, (db) =>
      db.prepare("UPDATE jobs SET state='unknown' WHERE id=? AND state='pending'").run(id),
    );
    return { state: "unknown" };
  }
}
const schema = (...fields: string[]) => ({
  type: "object",
  properties: Object.fromEntries(fields.map((k) => [k, { type: "string" }])),
  required: fields,
  additionalProperties: false,
});
const delivery = z.object({
  mode: z.literal("webhook"),
  url: z.string().max(4096),
  secret: z
    .string()
    .regex(/^whsec_[a-zA-Z0-9+/]+=*$/)
    .max(100),
});
const subscribe = z.object({
  name: z.literal(eventName),
  arguments: z.strictObject({ pair: z.string() }),
  delivery,
});
function equal(a: string, b: string) {
  return timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));
}
async function register(home: string, pair: string, input: unknown, post: Delivery) {
  const { arguments: args, delivery: d } = subscribe.parse(input);
  if (!equal(pair, args.pair)) throw Error("Pairing failed");
  callback(d.url);
  const key = Buffer.from(d.secret.slice(6), "base64");
  if (key.length < 24 || key.length > 64 || "whsec_" + key.toString("base64") !== d.secret)
    throw Error("Invalid key");
  const id = digest(JSON.stringify([pair, eventName, d.url]));
  const old = current(home);
  if (old && old.id !== id) throw Error("Disconnect the previous subscription first");
  const now = Date.now();
  const sub = { id, url: d.url, secret: d.secret, expires: now + 86400000, verified: now };
  if (old && old.secret === d.secret && now - old.verified < 300000) sub.verified = old.verified;
  else {
    const challenge = token();
    const result = await post(sub, randomUUID(), { type: "verification", challenge });
    if (!equal(challenge, z.object({ challenge: z.string() }).parse(JSON.parse(result)).challenge))
      throw Error("Verification failed");
  }
  storeDot(home, (db) => {
    db.prepare("DELETE FROM subscription WHERE expires<=?").run(now);
    const existing = db.prepare("SELECT id FROM subscription").get();
    if (existing && existing.id !== id) throw Error("Subscription changed");
    db.prepare("INSERT OR REPLACE INTO subscription VALUES(?,?,?,?,?)").run(
      id,
      d.url,
      d.secret,
      sub.expires,
      sub.verified,
    );
  });
  return { id, refreshBefore: new Date(sub.expires).toISOString(), cursor: null, truncated: false };
}
const tool = z.object({
  name: z.enum(["get_neko_request", "reply_to_neko"]),
  arguments: z.strictObject({
    request_id: z.string().uuid(),
    text: z.string().trim().min(1).max(8000).optional(),
  }),
});
function call(home: string, input: unknown) {
  const { name, arguments: args } = tool.parse(input);
  const sub = current(home);
  if (!sub) throw Error("Not connected");
  const result = storeDot(home, (db) => {
    const job = db
      .prepare("SELECT prompt,reply FROM jobs WHERE id=? AND sub=? AND created>?")
      .get(args.request_id, sub.id, Date.now() - 86400000);
    if (!job) throw Error("Request unavailable");
    if (name === "get_neko_request") return { request: job.prompt, answered: job.reply !== null };
    if (!args.text || (job.reply !== null && job.reply !== args.text)) throw Error("Invalid reply");
    db.prepare("UPDATE jobs SET state='answered',reply=? WHERE id=?").run(
      args.text,
      args.request_id,
    );
    return { received: true };
  });
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
}
export async function dotRpc(
  home: string,
  pair: string,
  method: string,
  params: unknown,
  post: Delivery = deliver,
) {
  const info = {
    capabilities: { tools: {}, events: {} },
    serverInfo: { name: "neko-dot", version: "1.0.0" },
  };
  switch (method) {
    case "initialize":
      return { ...info, protocolVersion: "2025-03-26" };
    case "server/discover":
      return { ...info, resultType: "complete", supportedVersions: ["2026-07-28"] };
    case "ping":
      return {};
    case "events/list":
      return {
        events: [
          {
            name: eventName,
            description:
              "A personal Neko request is ready. Use the pairing code provided by the owner.",
            delivery: ["webhook"],
            inputSchema: schema("pair"),
            payloadSchema: schema("request_id"),
          },
        ],
      };
    case "events/subscribe":
      return register(home, pair, params, post);
    case "events/unsubscribe": {
      const p = z
        .object({
          id: z.string().optional(),
          delivery: z.object({ url: z.string() }).optional(),
          arguments: z.object({ pair: z.string() }).optional(),
        })
        .parse(params);
      const sub = current(home);
      if (
        sub &&
        (p.id === sub.id || (p.delivery?.url === sub.url && equal(pair, p.arguments?.pair ?? "")))
      )
        storeDot(home, (db) => db.prepare("DELETE FROM subscription WHERE id=?").run(sub.id));
      return {};
    }
    case "tools/list":
      return {
        tools: [
          {
            name: "get_neko_request",
            description: "Read one explicit user request by event ID.",
            inputSchema: schema("request_id"),
            annotations: { readOnlyHint: true },
          },
          {
            name: "reply_to_neko",
            description: "Return one text answer for the specified request to Neko.",
            inputSchema: schema("request_id", "text"),
          },
        ],
      };
    case "tools/call":
      return call(home, params);
    default:
      throw Error("Method not found");
  }
}
