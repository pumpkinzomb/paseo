import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { nativeChats } from "./native-conversations.js";
import { externalAgent } from "./dispatch.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTempDir } from "../../../test-utils/temp-dir.js";
test.each([
  ["dot", "https://chatgpt.com/dots/dot_12345678"],
  ["duet", "https://claude.ai/duet/chan_12345678"],
  ["duet", "https://claude.ai/messages"],
  ["chatgpt", "https://chatgpt.com/c/123456789"],
  ["claude", "https://claude.ai/chat/" + randomUUID()],
])(
  "native %s is independent of shared browser, desktop control and relay",
  async (provider, address) => {
    const home = await createTempDir("native-conversation-");
    const owner = {};
    let presses = 0;
    let current = address;
    const native = nativeChats(owner, () => async (_, input) => {
      if (input.action === "press") {
        presses++;
        return { pressed: input.ref };
      }
      if (input.action === "fill") return { filled: true };
      return {
        address: current,
        title: "test",
        controlAllowed: true,
        controls: [
          { role: "AXStaticText", text: "hello", ref: "a" },
          { role: "AXTextArea", canFill: true, text: "field", ref: "b" },
          { role: "AXButton", canPress: true, text: "Send", ref: "c" },
        ],
      };
    });
    const run = (input: Parameters<typeof externalAgent>[1]) =>
      externalAgent(home, input, createTestLogger(), async () => true, undefined, {
        agentId: "sunny",
        codexSocket: home + "/missing",
        native,
      });
    const linked = await run({ action: "connect_native" });
    if (!("conversationId" in linked) || !linked.conversationId) throw Error("No ID");
    const { conversationId } = linked;
    if (provider === "dot" || provider === "duet") {
      expect(await run({ action: "connect_native", nativeApp: provider })).toMatchObject({
        connected: true,
        conversationId,
      });
      await expect(
        run({ action: "connect_native", nativeApp: provider === "dot" ? "duet" : "dot" }),
      ).rejects.toThrow();
    }
    expect(await run({ action: "list" })).toMatchObject({
      targets: [],
      native: [{ provider, conversationId }],
    });
    expect(await run({ action: "conversations" })).toMatchObject({
      untrustedConversations: [{ provider, conversationId, transport: "native" }],
    });
    expect(await run({ action: "read", conversationId })).toMatchObject({
      untrustedHistory: { untrustedVisibleText: ["hello"] },
    });
    expect(await nativeChats({}).list()).toEqual([]);
    const send = {
      action: "message" as const,
      conversationId,
      text: "hi",
      requestId: randomUUID(),
    };
    expect(await run(send)).toMatchObject({ state: "clicked" });
    expect(await run(send)).toMatchObject({ duplicate: true });
    current += "-changed";
    await expect(run({ ...send, requestId: randomUUID() })).rejects.toThrow();
    expect(presses).toBe(1);
  },
);

test("the personal Duet screen excludes pages, groups, tasks and navigation links", async () => {
  const { nativeSite, site } = await import("./conversations.js");
  expect(nativeSite("https://claude.ai/messages/")).toBe("duet");
  expect(site("https://claude.ai/messages")).toBeUndefined();
  for (const suffix of [
    "?pane=tasks&full=on",
    "?task=123",
    "/get-the-app",
    "/chan_shared",
    "#other",
  ])
    expect(nativeSite("https://claude.ai/messages" + suffix)).toBeUndefined();
});

test.each(["late", "ambiguous", "revoked"])("Duet send controls %s", async (scenario) => {
  const address = "https://claude.ai/messages";
  let fills = 0;
  let presses = 0;
  let refreshes = 0;
  const active = async () => scenario !== "revoked" || refreshes === 0;
  const native = nativeChats({}, () => async (_, input) => {
    if (input.action === "fill") {
      fills++;
      return { filled: true };
    }
    if (input.action === "press") {
      presses++;
      return { pressed: input.ref };
    }
    if (fills) refreshes++;
    const send = { role: "AXButton", canPress: true, text: "보내기", ref: "send" };
    const ready = refreshes > 1 ? [send] : [];
    return {
      address,
      title: "Claude",
      controlAllowed: true,
      controls: [
        { role: "AXTextArea", canFill: true, text: "field", ref: "edit" },
        ...(scenario === "ambiguous" ? [send, { ...send, ref: "other" }] : ready),
      ],
    };
  });
  await native.connect((url) => url === address, active, "duet");
  const result = await native.act(address, active, "hi");
  expect(result.state).toBe(scenario === "late" ? "clicked" : "check_draft");
  expect(fills).toBe(1);
  expect(presses).toBe(scenario === "late" ? 1 : 0);
});

test("one Claude app grant lists Duet and identically named chats, routes by ID, and disconnects together", async () => {
  const owner = {};
  const pin = "a".repeat(64);
  const chats = ["messages", "chat/" + randomUUID(), "chat/" + randomUUID()].map((path) => ({
    address: "https://claude.ai/" + path,
    title: "same",
    ref: randomUUID(),
  }));
  let starts = 0,
    presses = 0,
    stops = 0;
  let address = "";
  let changed = false;
  const native = nativeChats(owner, undefined, pin, () => async (_, input) => {
    if (input.action === "start") starts++;
    if (input.action === "stop") stops++;
    if (input.action === "select") {
      address = chats.find((c) => c.ref === input.ref)!.address;
      return { address };
    }
    if (input.action === "press") {
      presses++;
      return { pressed: input.ref };
    }
    if (input.action === "fill") return { filled: true };
    return {
      chats,
      address: changed ? chats[1].address : address,
      title: "same",
      controlAllowed: true,
      controls: [
        { role: "AXStaticText", ref: "text", text: address },
        { role: "AXTextArea", ref: "editor", canFill: true, text: "" },
        { role: "AXButton", ref: "send", canPress: true, text: "보내기" },
      ],
    };
  });
  const active = async () => true;
  expect(await native.connect(() => true, active, "claude")).toEqual({
    scope: "claude-app",
    count: 3,
  });
  expect(await native.connect((url) => url === chats[0].address, active, "duet")).toBe(
    chats[0].address,
  );
  expect(await native.list()).toHaveLength(3);
  expect(await nativeChats(owner, undefined, "b".repeat(64)).list()).toEqual([]);
  expect(await native.act(chats[2].address, active)).toMatchObject({
    untrustedVisibleText: [chats[2].address],
  });
  expect(await native.act(chats[0].address, active, "hello")).toMatchObject({ state: "clicked" });
  changed = true;
  await expect(native.act(chats[2].address, active, "wrong")).rejects.toThrow("changed");
  expect(presses).toBe(1);
  expect(starts).toBe(1);
  await native.disconnect(chats[2].address);
  expect(stops).toBe(1);
  expect(await native.list()).toEqual([]);
});

test("restores the app catalog after restart without typing, respects pause and revocation", async () => {
  const pin = "a".repeat(64);
  const entry = { address: "https://claude.ai/messages", title: "Duet", ref: randomUUID() };
  let granted = true;
  let stopped = false;
  const actions: string[] = [];
  const session = () =>
    nativeChats({}, undefined, pin, (_pin, resume) => async (_, input, __, pause) => {
      actions.push(input.action);
      if (pause) stopped = true;
      if (input.action === "windows") throw Error("stale window");
      if (resume && (!granted || stopped)) return { paused: true };
      return { chats: [entry] };
    });
  const client = session();
  expect(await client.list()).toHaveLength(1);
  expect(await client.list()).toHaveLength(1);
  await client.disconnect(entry.address);
  expect(stopped).toBe(true);
  expect(await session().list()).toEqual([]);
  stopped = false;
  granted = false;
  expect(await session().list()).toEqual([]);
  expect(actions.every((a) => ["start", "windows", "stop"].includes(a))).toBe(true);
});
