import { EventEmitter } from "node:events";
import { createHmac, randomUUID, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, vi } from "vitest";
import { createTempDir } from "../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { externalAgent } from "./dispatch.js";
import { dotAction, dotRpc, dotRoute, callback, publicIP, storeDot } from "./dot-events.js";
vi.mock("node:https", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:https")>()),
  request: vi.fn(),
}));
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  resolve4: vi.fn(),
}));
const pair = randomBytes(16).toString("hex");
const params = {
  name: "neko.request",
  arguments: { pair },
  delivery: {
    mode: "webhook",
    url: "https://chatgpt.com/example",
    secret: "whsec_" + randomBytes(32).toString("base64"),
  },
};
const active = async () => true;
async function fixture() {
  const home = await createTempDir("neko-dot-");
  await mkdir(join(home, "external-agents-v1"));
  const echo = vi.fn(async (_sub: unknown, _id: string, body: object) => JSON.stringify(body));
  const rpc = (method: string, input: unknown) => dotRpc(home, pair, method, input, echo);
  return { home, rpc, echo };
}
test("Dot pairs only on a valid challenge and rejects another callback", async () => {
  const { home, rpc, echo } = await fixture();
  await expect(
    rpc("events/subscribe", { ...params, arguments: { pair: "wrong" } }),
  ).rejects.toThrow();
  await expect(
    dotRpc(home, pair, "events/subscribe", params, async () => '{"challenge":"invalid"}'),
  ).rejects.toThrow();
  expect(await dotRoute(home)).toBeUndefined();
  const result = await rpc("events/subscribe", params);
  expect(await rpc("events/subscribe", params)).toEqual(
    expect.objectContaining({ id: (result as { id: string }).id }),
  );
  expect(echo).toHaveBeenCalledTimes(1);
  await expect(
    rpc("events/subscribe", {
      ...params,
      delivery: { ...params.delivery, url: "https://chatgpt.com/other" },
    }),
  ).rejects.toThrow();
  await rpc("events/unsubscribe", { delivery: { url: params.delivery.url }, arguments: { pair } });
  expect(await dotRoute(home)).toBeUndefined();
});
test("coordinator sees only paired exchanges, notification omits text, reply is final", async () => {
  const { home, rpc } = await fixture();
  const run = (input: Parameters<typeof externalAgent>[1]) =>
    externalAgent(home, input, createTestLogger(), active, undefined, { agentId: "sunny" });
  await rpc("events/subscribe", params);
  const route = await dotRoute(home);
  if (!route) throw Error("missing route");
  const list = await run({ action: "conversations", nativeApp: "dot" });
  if (!("untrustedConversations" in list)) throw Error("missing listing");
  expect(list.untrustedConversations).toMatchObject([{ provider: "dot", transport: "mcp-events" }]);
  const conversationId = list.untrustedConversations[0].conversationId;
  const id = randomUUID();
  const post = vi.fn(async () => "");
  expect(await dotAction(home, route.address, active, "test question", id, post)).toEqual({
    state: "accepted",
  });
  await expect(dotAction(home, route.address, active, "test question", id, post)).rejects.toThrow();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(
    expect.anything(),
    id,
    expect.objectContaining({ data: { request_id: id } }),
  );
  expect(await run({ action: "read", conversationId })).toMatchObject({
    untrustedHistory: { messages: [{ state: "pending", reply: null }] },
  });
  const read = await rpc("tools/call", { name: "get_neko_request", arguments: { request_id: id } });
  expect(JSON.stringify(read)).toContain("test question");
  const answer = (text: string) =>
    rpc("tools/call", { name: "reply_to_neko", arguments: { request_id: id, text } });
  await answer("test reply");
  await answer("test reply");
  await expect(answer("changed")).rejects.toThrow();
  expect(await run({ action: "read", conversationId })).toMatchObject({
    untrustedHistory: { messages: [{ state: "answered", reply: "test reply" }] },
  });
  storeDot(home, (db) => db.exec("UPDATE subscription SET expires=0"));
  await expect(answer("expired")).rejects.toThrow();
  expect(await dotRoute(home)).toBeUndefined();
});
test("no delivery on coordinator change, uncertain delivery does not retry", async () => {
  const { home, rpc } = await fixture();
  await rpc("events/subscribe", params);
  const route = await dotRoute(home);
  if (!route) throw Error("missing route");
  const post = vi.fn(async () => {
    throw Error("connection reset");
  });
  await expect(
    dotAction(home, route.address, async () => false, "no", randomUUID(), post),
  ).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
  expect(await dotAction(home, route.address, active, "yes", randomUUID(), post)).toEqual({
    state: "unknown",
  });
  expect(post).toHaveBeenCalledTimes(1);
});
test("rejects local, credentialed and lookalike webhook destinations", () => {
  for (const ip of [
    "127.0.0.1",
    "192.168.1.2",
    "169.254.169.254",
    "::1",
    "100.64.0.1",
    "172.31.5.2",
    "10.0.0.2",
    "203.0.113.1",
  ])
    expect(publicIP(ip)).toBe(false);
  expect(publicIP("8.8.8.8")).toBe(true);
  for (const url of [
    "https://openai.com.bad.example/a",
    "http://chatgpt.com",
    "https://a@openai.com",
    "https://localhost",
    "https://openai.com:3000",
  ])
    expect(() => callback(url)).toThrow();
});

test("external_agent message signs one event and never replays the user instruction", async () => {
  const { home, rpc } = await fixture();
  await rpc("events/subscribe", params);
  const run = (input: Parameters<typeof externalAgent>[1]) =>
    externalAgent(home, input, createTestLogger(), active, undefined, { agentId: "sunny" });
  const list = await run({ action: "conversations", nativeApp: "dot" });
  if (!("untrustedConversations" in list)) throw Error("missing listing");
  const conversationId = list.untrustedConversations[0].conversationId;
  const requestId = randomUUID();
  const bodies: string[] = [];
  const headers: Record<string, string>[] = [];
  const dns = await import("node:dns/promises");
  const https = await import("node:https");
  const resolve = vi
    .mocked(dns.resolve4)
    .mockImplementation((async () => ["8.8.8.8"]) as unknown as typeof dns.resolve4);
  const fake = (
    _url: URL,
    opts: { headers: Record<string, string> },
    done: (res: EventEmitter) => void,
  ) => {
    headers.push(opts.headers);
    return Object.assign(new EventEmitter(), {
      end(body: string) {
        bodies.push(body);
        const res = Object.assign(new EventEmitter(), { statusCode: 202 });
        done(res);
        res.emit("end");
      },
    });
  };
  const send = vi.mocked(https.request).mockImplementation(fake as unknown as typeof https.request);
  try {
    const input = { action: "message" as const, conversationId, requestId, text: "private test" };
    expect(await run(input)).toEqual({ state: "accepted" });
    expect(await run(input)).toEqual({ state: "accepted", duplicate: true });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain(input.text);
    const signed = createHmac("sha256", Buffer.from(params.delivery.secret.slice(6), "base64"))
      .update([requestId, headers[0]["webhook-timestamp"], bodies[0]].join("."))
      .digest("base64");
    expect(headers[0]["webhook-signature"]).toEqual("v1," + signed);
  } finally {
    resolve.mockRestore();
    send.mockRestore();
  }
});
