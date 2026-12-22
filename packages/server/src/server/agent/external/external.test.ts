import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";

import { join } from "node:path";
import { WebSocketServer } from "ws";
import { test, expect, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTempDir } from "../../../test-utils/temp-dir.js";
import { externalAgent } from "./dispatch.js";
import { manageExternalAgents } from "./registry.js";
import { viaCodex } from "./transports.js";
const logger = createTestLogger();
const active = async () => true;
const dot = {
  kind: "add",
  provider: "dot",
  name: "Dot",
  address: "test@dotmail.com",
  sender: "owner@example.org",
} as const;
test("one outbound instruction across concurrent retries, no blind retry after an unknown outcome", async () => {
  const home = await createTempDir("external-");
  await expect(
    manageExternalAgents(home, { ...dot, address: "me@dotmail.com.other.org" }),
  ).rejects.toThrow();
  const target = (await manageExternalAgents(home, dot)).targets[0].id;
  const input = { action: "send", target, text: "preview", requestId: randomUUID() } as const;
  const call = vi.fn(async () => {
    throw Error("timeout");
  });
  const run = (id: string) =>
    externalAgent(home, { ...input, requestId: id }, logger, active, {
      codex: viaCodex,
      dot: call,
    });
  await expect(externalAgent(home, input, logger, async () => false)).rejects.toThrow();
  await Promise.all([run(input.requestId), run(input.requestId)]);
  expect(await run(input.requestId)).toMatchObject({ state: "unknown" });
  await expect(run(randomUUID())).rejects.toThrow(/existing/);
  expect(call).toHaveBeenCalledTimes(1);
  await manageExternalAgents(home, { kind: "remove", id: target });
  expect((await manageExternalAgents(home, { kind: "list" })).messages).toEqual([]);
});
test("Duet requires a verified handoff and a registered Claude URL", async () => {
  const home = await createTempDir("external-");
  const entry = {
    kind: "add",
    name: "Duet",
    provider: "duet",
    address: "https://claude.ai/duet",
  } as const;
  await expect(
    manageExternalAgents(home, { ...entry, address: "https://claude.ai.evil.org/duet" }),
  ).rejects.toThrow();
  const target = (await manageExternalAgents(home, entry)).targets[0].id;
  const requestId = randomUUID();
  expect(
    await externalAgent(
      home,
      { action: "send", requestId, target, text: "status" },
      logger,
      active,
    ),
  ).toMatchObject({ state: "manual", conversationUrl: entry.address });
  await manageExternalAgents(home, { kind: "resolve", id: requestId, reply: "ok" });
  expect(await externalAgent(home, { action: "check", requestId }, logger, active)).toMatchObject({
    state: "answered",
    untrustedReply: "ok",
  });
});
test("real stdio channel claims a request once, rejects unrelated replies and persists the answer", async () => {
  const home = await createTempDir("external-");
  const add = { kind: "add", provider: "claude-code", address: "", name: "Code" } as const;
  const first = (await manageExternalAgents(home, add)).targets[0];
  const second = (await manageExternalAgents(home, { ...add, name: "Code2" })).targets[1];
  const requestId = randomUUID();
  const send = { action: "send", target: first.id, text: "status", requestId } as const;
  expect(await externalAgent(home, send, logger, active)).toMatchObject({ state: "queued" });
  const otherId = randomUUID();
  await externalAgent(home, { ...send, target: second.id, requestId: otherId }, logger, active);
  const processChild = spawn(process.execPath, JSON.parse(first.setup!).mcpServers.neko.args);
  const lines = createInterface({ input: processChild.stdout })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await lines.next()).value);
  const rpc = (method: string, params: unknown, id?: number) =>
    processChild.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  try {
    rpc("initialize", { protocolVersion: "2025-06-18" }, 1);
    expect((await read()).result.capabilities.experimental["claude/channel"]).toEqual({});
    rpc("notifications/initialized", {});
    expect((await read()).params.meta.request_id).toBe(requestId);
    const reply = async (id: string) => {
      rpc("tools/call", { name: "neko_reply", arguments: { request_id: id, text: "done" } }, 2);
      return (await read()).result.isError;
    };
    expect(await reply(otherId)).toBe(true);
    expect(await reply(requestId)).toBe(false);
    expect(await reply(requestId)).toBe(true);
    expect(await externalAgent(home, send, logger, active)).toMatchObject({
      state: "answered",
      untrustedReply: "done",
    });
    const next = randomUUID();
    await externalAgent(home, { ...send, text: "next", requestId: next }, logger, active);
    expect((await read()).params.meta.request_id).toBe(next);
    await manageExternalAgents(home, { kind: "remove", id: first.id });
  } finally {
    processChild.kill();
  }
});
test.skipIf(process.platform === "win32")(
  "Codex uses a Unix WebSocket, resumes only the selected idle session, checks exact turn and steers only its active turn",
  async () => {
    const home = await createTempDir("nx-");
    const path = join(home, "c.sock");

    const http = createServer();
    const server = new WebSocketServer({ server: http });
    http.listen(path);
    await once(http, "listening");
    let status = "idle";
    const id = randomUUID();
    const methods: string[] = [];
    let skipCatalogOnce = false;
    server.on("connection", (socket) =>
      socket.on("message", (data) => {
        const { id: rpcId, method, params } = JSON.parse(data.toString());
        methods.push(method);
        if (method === "initialized") return;
        const turns = [
          {
            id: "turn",
            status: status === "active" ? "inProgress" : "completed",
            items: [{ type: "agentMessage", text: "result" }],
          },
        ];
        const results: Record<string, unknown> = {
          initialize: {},
          "thread/loaded/list": { data: [] },
          "thread/resume": { thread: { id, status: { type: "idle" }, turns: [] } },
          "thread/list": {
            data: [
              { id, name: "Known" },
              { id: randomUUID(), name: "Not loaded" },
            ],
          },
          "thread/read": { thread: { id, status: { type: status }, turns: [] } },
          "thread/turns/list": { data: turns },
          "turn/start": { turn: { id: "turn" } },
          "turn/steer": { turnId: params.expectedTurnId },
        };
        if (method === "thread/list" && skipCatalogOnce) {
          skipCatalogOnce = false;
          socket.send(JSON.stringify({ id: rpcId, result: { data: [] } }));
          return;
        }
        socket.send(JSON.stringify({ id: rpcId, result: results[method] }));
      }),
    );
    try {
      const run = (existing?: string) => viaCodex(logger, id, "test", existing, path);
      expect(await run()).toMatchObject({ state: "accepted", turn: "turn" });
      expect(await run("turn")).toMatchObject({ state: "answered", reply: "result" });
      expect(await run("another")).toMatchObject({ state: "accepted" });
      status = "active";
      expect(await run()).toMatchObject({ state: "accepted", turn: "turn" });
      status = "notLoaded";
      expect(await run()).toMatchObject({ state: "accepted" });
      expect(methods.filter((x) => x.startsWith("turn/"))).toEqual([
        "turn/start",
        "turn/steer",
        "turn/start",
      ]);
      status = "idle";
      const ctx = { agentId: "sunny", codexSocket: path };
      const { conversationAction } = await import("./conversations.js");
      const list = await conversationAction(home, ctx, { action: "conversations" }, active);
      expect(list.untrustedConversations).toEqual([
        { title: "Known", provider: "codex", conversationId: expect.any(String) },
        { title: "Not loaded", provider: "codex", conversationId: expect.any(String) },
      ]);
      const conversationId = list.untrustedConversations![0].conversationId;
      const filtered = await conversationAction(
        home,
        ctx,
        { action: "conversations", nativeApp: "chatgpt" },
        active,
      );
      expect(filtered.untrustedConversations).toEqual([]);
      skipCatalogOnce = true;
      const read = await conversationAction(home, ctx, { action: "read", conversationId }, active);
      expect(read.untrustedHistory).toEqual([{ role: "agentMessage", text: "result" }]);
      const msg = { action: "message", text: "test", conversationId, requestId: randomUUID() };
      expect(
        await externalAgent(
          home,
          msg as typeof msg & { action: "message" },
          logger,
          active,
          undefined,
          ctx,
        ),
      ).toMatchObject({ state: "accepted" });
      expect(await conversationAction(home, ctx, msg, active)).toMatchObject({ duplicate: true });
      expect(methods.filter((m) => m === "turn/start")).toHaveLength(3);
      expect(methods.filter((m) => m === "thread/resume")).toHaveLength(1);
    } finally {
      server.close();
      http.close();
    }
  },
);

test("a stale coordinator cannot send and an expired channel cannot wake hours later", async () => {
  const home = await createTempDir("external-");
  const target = (
    await manageExternalAgents(home, {
      kind: "add",
      provider: "claude-code",
      address: "",
      name: "Local",
    })
  ).targets[0].id;
  const input = { action: "send", text: "test", target, requestId: randomUUID() } as const;
  let checks = 0;
  await expect(externalAgent(home, input, logger, async () => ++checks === 1)).rejects.toThrow(
    /changed/,
  );
  expect((await manageExternalAgents(home, { kind: "list" })).messages).toHaveLength(0);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await externalAgent(home, input, logger, active);
    clock.mockReturnValue(now + 3600001);
    expect(
      await externalAgent(home, { action: "check", requestId: input.requestId }, logger, active),
    ).toMatchObject({ state: "failed" });
  } finally {
    clock.mockRestore();
  }
});

test.each(["dot", "duet"] as const)(
  "coordinator uses a registered %s peer once, then only checks the same relay request",
  async (provider) => {
    const home = await createTempDir("external-");
    const peer = provider + "-web";
    const entry = { kind: "add", provider, name: "Web", address: "tincan:" + peer } as const;
    await expect(
      manageExternalAgents(home, { ...entry, address: "tincan:arbitrary" }),
    ).rejects.toThrow();
    const target = (await manageExternalAgents(home, entry)).targets[0].id;
    const { parseReceipt } = await import("./tincan.js");
    const tincan = vi.fn(
      async (to: Parameters<typeof parseReceipt>[0], _msg: string, turn: string) =>
        parseReceipt(
          to,
          turn ? to + " replied (done):\nOK" : "Request abc: held, waiting for approval.",
          turn || undefined,
        ),
    );
    const transport = { tincan, dot: vi.fn(), codex: vi.fn() };
    const requestId = randomUUID();
    const send = { action: "send", target, requestId, text: "test" } as const;
    await expect(externalAgent(home, send, logger, active, transport)).resolves.toMatchObject({
      state: "accepted",
    });
    await externalAgent(home, send, logger, active, transport);
    expect(tincan).toHaveBeenCalledTimes(1);
    await expect(
      externalAgent(home, { action: "check", requestId }, logger, active, transport),
    ).resolves.toMatchObject({ state: "answered", untrustedReply: "OK" });
    expect(tincan.mock.calls.map(([id, , turn]) => [id, turn])).toEqual([
      [peer, ""],
      [peer, "abc"],
    ]);
    expect(transport.dot).not.toHaveBeenCalled();
    expect(parseReceipt("dot-web", "duet-web replied (done):\nOK").state).toBe("unknown");
  },
);

test("missing Tincan executable is a setup failure, not a delivery or a fallback to Mail", async () => {
  const { viaTincan } = await import("./tincan.js");
  vi.stubEnv("PATH", await createTempDir("empty-cli-path-"));
  try {
    expect(await viaTincan("dot-web", "test", "", active)).toMatchObject({
      state: "failed",
      reply: expect.stringContaining("Not sent"),
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

test("a missing local socket starts once for concurrent callers, permission errors never restart", async () => {
  const { recoverConnection } = await import("./transports.js");
  const start = vi.fn(async () => {});
  const connect = () =>
    vi
      .fn()
      .mockRejectedValueOnce(Object.assign(Error(), { code: "ENOENT" }))
      .mockResolvedValue("connected");
  expect(
    await Promise.all([recoverConnection(connect(), start), recoverConnection(connect(), start)]),
  ).toEqual(["connected", "connected"]);
  expect(start).toHaveBeenCalledTimes(1);
  await expect(
    recoverConnection(async () => {
      throw Object.assign(Error(), { code: "EACCES" });
    }, start),
  ).rejects.toMatchObject({ code: "EACCES" });
  expect(start).toHaveBeenCalledTimes(1);
});
