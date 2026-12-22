import { personalPreference } from "@getpaseo/protocol/personal-preferences";
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { nativeChats } from "./native-conversations.js";
import { externalAgent } from "./dispatch.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTempDir } from "../../../test-utils/temp-dir.js";
test.each([
  ["dot", "neko-dot:" + randomUUID()],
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

test("personal Duet reads minimized text without enumerating the Claude sidebar or sending", async () => {
  const home = await createTempDir("duet-direct-");
  const address = "https://claude.ai/messages";
  const other = "https://claude.ai/chat/" + randomUUID();
  const actions: string[] = [];
  let empty = false;
  const native = nativeChats({}, undefined, "a".repeat(64), (_pin, _resume, direct) => {
    expect(direct).toBe(true);
    return async (_owner, input, _anchor, _pause, duetOnly) => {
      actions.push(input.action);
      if (input.action === "windows" || input.action === "start") {
        expect(duetOnly).toBe(true);
        return {
          minimized: true,
          chats: [
            { address, ref: randomUUID(), title: "Duet" },
            { address: other, ref: randomUUID(), title: "unrelated" },
          ],
        };
      }
      if (input.action === "select") return { address };
      return {
        address,
        title: "Duet",
        minimized: true,
        controlAllowed: false,
        controls: empty
          ? []
          : [
              { role: "AXStaticText", text: "reply", ref: "text" },
              { role: "AXTextArea", canFill: true, text: "", ref: "editor" },
            ],
      };
    };
  });
  const run = (input: Parameters<typeof externalAgent>[1]) =>
    externalAgent(home, input, createTestLogger(), async () => true, undefined, {
      agentId: "sunny",
      native,
    });
  const linked = await run({ action: "connect_native", nativeApp: "duet" });
  if (!("conversationId" in linked) || !linked.conversationId) throw Error("Missing Duet");
  const { conversationId } = linked;
  const listing = await run({ action: "conversations", nativeApp: "duet" });
  expect(listing).toMatchObject({
    untrustedConversations: [{ provider: "duet", writable: false, conversationId }],
  });
  expect(JSON.stringify(listing)).not.toContain("unrelated");
  expect(await run({ action: "read", conversationId })).toMatchObject({
    untrustedHistory: { untrustedVisibleText: ["reply"] },
  });
  expect(await native.act(address, async () => true, "draft")).toMatchObject({ state: "not_sent" });
  expect(actions).not.toContain("fill");
  empty = true;
  await expect(run({ action: "read", conversationId })).rejects.toThrow(/minimized/);
});

test("Dot only uses its own window, keeps a minimized route and detects replacement", async () => {
  const home = await createTempDir("dot-window-");
  let address = "https://chatgpt.com/dots/dot_12345678";
  let empty = false;
  const actions: string[] = [];
  const native = nativeChats(
    {},
    () => async (_, input) => {
      actions.push(input.action);
      return {
        address,
        title: "Dot",
        controlAllowed: true,
        minimized: true,
        controls: empty
          ? []
          : [
              { role: "AXStaticText", ref: "a", text: "reply" },
              { role: "AXTextArea", ref: "b", text: "", canFill: true },
            ],
      };
    },
    "1".repeat(64),
    () => {
      throw Error("Unexpected Claude launch");
    },
  );
  const run = (input: Parameters<typeof externalAgent>[1]) =>
    externalAgent(home, input, createTestLogger(), async () => true, undefined, {
      native,
      agentId: "sunny",
    });
  const result = await run({ action: "connect_native", nativeApp: "dot" });
  if (!("conversationId" in result) || !result.conversationId) throw Error("Missing Dot");
  const { conversationId } = result;
  expect(await run({ action: "conversations", nativeApp: "dot" })).toMatchObject({
    untrustedConversations: [{ conversationId, writable: false }],
  });
  empty = true;
  await expect(run({ action: "read", conversationId })).rejects.toThrow(/minimized/);
  empty = false;
  expect(await run({ action: "read", conversationId })).toMatchObject({
    untrustedHistory: { untrustedVisibleText: ["reply"] },
  });
  expect(await native.act(address, async () => true, "test")).toMatchObject({ state: "not_sent" });
  address = "https://chatgpt.com/dots/dot_98765432";
  await expect(run({ action: "read", conversationId })).rejects.toThrow(/Refresh/);
  expect(actions).not.toContain("fill");
  expect(actions).not.toContain("press");
});
test.each(["dot", "duet"] as const)(
  "missing %s window never falls back to another app",
  async (target) => {
    const actions: string[] = [];
    const fail = async (_: unknown, input: { action: string }) => {
      actions.push(input.action);
      throw Error("native_window_missing");
    };
    const native = nativeChats(
      {},
      () => fail,
      "a".repeat(64),
      () => fail,
    );
    await expect(
      native.connect(
        () => true,
        async () => true,
        target,
      ),
    ).rejects.toThrow("native_window_missing");
    expect(actions).toEqual(["start", "stop"]);
  },
);

test.each([true, false])(
  "Duet resume respects explicit pause=%s in the same session",
  async (explicitPause) => {
    let attempts = 0;
    const native = nativeChats({}, undefined, "a".repeat(64), () => async () => {
      attempts++;
      if (attempts === 1) return { paused: true, explicitPause };
      return {
        chats: [{ address: "https://claude.ai/messages", title: "Duet", ref: randomUUID() }],
      };
    });
    expect(await native.list("duet")).toEqual([]);
    expect(await native.list("duet")).toHaveLength(explicitPause ? 0 : 1);
    expect(attempts).toBe(explicitPause ? 1 : 2);
  },
);

test("a Claude announcement over the personal URL never counts as a reply or an editor", async () => {
  const address = "https://claude.ai/messages";
  const chat = { address, title: "Duet", ref: randomUUID() };
  const actions: string[] = [];
  let dialog = true;
  const client = nativeChats({}, undefined, "a".repeat(64), () => async (_, input) => {
    actions.push(input.action);
    if (input.action === "start") return { chats: [chat] };
    if (input.action === "select") return { address };
    return {
      address,
      title: "Duet",
      controlAllowed: true,
      dialog,
      controls: [
        { role: "AXStaticText", ref: "text", text: dialog ? "Opus" : "reply" },
        { role: "AXTextArea", ref: "field", canFill: true, text: "" },
      ],
    };
  });
  await client.list("duet");
  await expect(client.act(address, async () => true)).rejects.toThrow("duet_dialog_open");
  await expect(client.act(address, async () => true, "hello")).rejects.toThrow("duet_dialog_open");
  expect(actions).not.toContain("fill");
  expect(actions).not.toContain("press");
  dialog = false;
  expect(await client.act(address, async () => true)).toMatchObject({
    untrustedVisibleText: ["reply"],
  });
});

test.each(["switched", "minimized", "read-only"])(
  "Dot never presses Send after the conversation becomes %s during entry",
  async (scenario) => {
    const address = "https://chatgpt.com/dots/dot_12345678";
    let filled = false;
    let presses = 0;
    const active = async () => true;
    const native = nativeChats({}, () => async (_, input) => {
      if (input.action === "fill") {
        filled = true;
        return { filled: true };
      }
      if (input.action === "press") {
        presses++;
        return { pressed: input.ref };
      }
      return {
        address: filled && scenario === "switched" ? address + "-other" : address,
        title: "Dot",
        controlAllowed: !filled || scenario !== "read-only",
        minimized: filled && scenario === "minimized",
        controls: [
          { role: "AXTextArea", ref: "field", canFill: true, text: "Message" },
          { role: "AXButton", ref: "button", canPress: true, text: "Send" },
        ],
      };
    });
    await native.connect((url) => url === address, active, "dot");
    const result = native.act(address, active, "test");
    if (scenario === "switched") await expect(result).rejects.toThrow("Conversation changed");
    else expect((await result).state).toBe("check_draft");
    expect(filled).toBe(true);
    expect(presses).toBe(0);
  },
);

test.each(["dot", "duet"] as const)(
  "already minimized %s uses only exposed controls without raising a window",
  async (provider) => {
    const address =
      provider === "dot" ? "https://chatgpt.com/dots/dot_12345678" : "https://claude.ai/messages";
    const actions: string[] = [];
    let capable = false;
    const active = async () => true;
    const native = nativeChats({}, () => async (_, input) => {
      actions.push(input.action);
      if (input.action === "fill") return { filled: true };
      if (input.action === "press") return { pressed: input.ref };
      return {
        address,
        title: provider,
        controlAllowed: true,
        minimized: true,
        backgroundInput: capable,
        controls: [
          { role: "AXTextArea", ref: "f", canFill: true, text: "Message" },
          { role: "AXButton", ref: "b", canPress: true, text: "Send" },
        ],
      };
    });
    await native.connect((url) => url === address, active, provider);
    actions.length = 0;
    expect((await native.act(address, active, "test")).state).toBe("not_sent");
    expect(actions).toEqual(["snapshot"]);
    actions.length = 0;
    capable = true;
    expect((await native.act(address, active, "test")).state).toBe("clicked");
    expect(actions).toEqual(["snapshot", "fill", "snapshot", "press"]);
  },
);

test("Dot connects with the existing coordinator grant and cannot transfer across anchors", async () => {
  const address = "https://chatgpt.com/dots/dot_test1234";
  const owner = {};
  const active = async () => true;
  let calls = 0;
  const pin = "a".repeat(64);
  const open: typeof import("../tools/window-assist.js").chatWindowBroker = (target, anchor) => {
    expect(target).toBe("dot");
    expect(anchor).toBe(pin);
    return async () => {
      calls++;
      return {
        address,
        title: "Dot",
        controlAllowed: true,
        controls: [{ role: "AXStaticText", text: "ok", ref: "one" }],
      };
    };
  };
  const first = nativeChats(owner, open, pin);
  const other = nativeChats(owner, open, "b".repeat(64));
  await first.connect((url) => url === address, active, "dot");
  expect(await other.list("dot")).toEqual([]);
  await expect(other.act(address, active)).rejects.toThrow(/Coordinator changed/);
  await expect(other.disconnect(address)).rejects.toThrow(/Coordinator changed/);
  expect(calls).toBe(1);
  expect(await first.act(address, active)).toMatchObject({ state: "read" });
});
test("the signed Dot path refuses absent or malformed coordinator anchors before spawning", async () => {
  const { chatWindowBroker } = await import("../tools/window-assist.js");
  for (const anchor of [undefined, "", "not-valid"])
    expect(() => chatWindowBroker("dot", anchor)).toThrow(/coordinator anchor/);
});

test.each(["dot", "duet"] as const)(
  "one-call %s read reattaches by exact ID across sessions and sends only once",
  async (nativeApp) => {
    const home = await createTempDir("personal-reattach-");
    const actions: string[] = [];
    const address =
      nativeApp === "dot" ? "https://chatgpt.com/dots/dot_12345678" : "https://claude.ai/messages";
    const broker: ReturnType<typeof import("../tools/window-assist.js").chatWindowBroker> = async (
      _,
      input,
    ) => {
      actions.push(input.action);
      if (nativeApp === "duet" && ["start", "windows"].includes(input.action))
        return { chats: [{ address, title: "Duet", ref: randomUUID() }] };
      if (input.action === "select") return { address };
      if (input.action === "fill") return { filled: true };
      if (input.action === "press") return { pressed: input.ref };
      return {
        address,
        title: "Personal",
        controlAllowed: true,
        controls: [
          { role: "AXStaticText", ref: "history", text: "hello" },
          { role: "AXTextArea", ref: "editor", text: "", canFill: true },
          { role: "AXButton", ref: "submit", text: "Send", canPress: true },
        ],
      };
    };
    const run = (input: Parameters<typeof externalAgent>[1]) =>
      externalAgent(
        home,
        { ...input, nativeApp },
        createTestLogger(),
        async () => true,
        undefined,
        {
          agentId: "sunny",
          broker: {
            execute: async () => {
              actions.push("browser");
              throw Error("unexpected browser");
            },
          },
          native: nativeChats(
            {},
            (target, _pin, resume) => {
              expect(resume).toBe(true);
              expect(target).toBe("dot");
              return broker;
            },
            "a".repeat(64),
            (_, resume, direct) => {
              expect([resume, direct]).toEqual([true, true]);
              return broker;
            },
          ),
        },
      );
    await expect(run({ action: "message", text: "test", requestId: randomUUID() })).rejects.toThrow(
      /conversationId/,
    );
    expect(actions).toEqual([]);
    expect(await personalPreference(home, { provider: nativeApp })).toBe("native");
    if (nativeApp === "duet") {
      await expect(
        personalPreference(home, { provider: nativeApp, method: "cli" }),
      ).rejects.toThrow("Unsupported");
      await expect(run({ action: "read", transport: "cli" })).rejects.toThrow("Unsupported");
      await expect(run({ action: "read", transport: "dot-cli" })).rejects.toThrow("dot-cli");
    } else {
      await personalPreference(home, { provider: nativeApp, method: "cli" });
      expect(await personalPreference(home, { provider: nativeApp })).toBe("cli");
      await personalPreference(home, { provider: nativeApp, method: "native" });
    }
    await expect(run({ action: "message", transport: "preferred" })).rejects.toThrow("Read first");
    expect(actions).toEqual([]);
    const result = await run({ action: "read", transport: "preferred" });

    expect(result).toMatchObject({
      provider: nativeApp,
      transport: "native",
      untrustedHistory: { untrustedVisibleText: ["hello"] },
    });
    if (!("conversationId" in result) || !result.conversationId) throw Error("No ID");
    const message = {
      action: "message" as const,
      conversationId: result.conversationId,
      requestId: randomUUID(),
      text: "test",
    };
    await expect(run({ ...message, conversationId: "0".repeat(64) })).rejects.toThrow(/changed/);
    expect(actions).not.toContain("fill");
    expect(await run(message)).toMatchObject({ state: "clicked" });
    expect(await run(message)).toMatchObject({ state: "clicked", duplicate: true });
    expect(actions.filter((x) => x === "fill" || x === "press" || x === "browser")).toEqual([
      "fill",
      "press",
    ]);
  },
);

test("multiple personal Duet entries cannot be selected by order", async () => {
  const native = nativeChats({}, undefined, "a".repeat(64), () => async () => ({
    chats: [1, 2].map(() => ({
      address: "https://claude.ai/messages",
      title: "Duet",
      ref: randomUUID(),
    })),
  }));
  await expect(
    native.connect(
      () => true,
      async () => true,
      "duet",
    ),
  ).rejects.toThrow(/duet_ambiguous/);
});

test("personal read cannot undo a user pause on Duet", async () => {
  const home = await createTempDir("paused-duet-");
  const actions: string[] = [];
  const native = nativeChats({}, undefined, "a".repeat(64), (_pin, resume) => async (_, input) => {
    expect(resume).toBe(true);
    actions.push(input.action);
    return { paused: true, explicitPause: true };
  });
  await expect(
    externalAgent(
      home,
      { action: "read", nativeApp: "duet" },
      createTestLogger(),
      async () => true,
      undefined,
      { agentId: "sunny", native },
    ),
  ).rejects.toThrow(/Duet paused/);
  expect(actions).toEqual(["start"]);
});

test("a Duet-only connection cannot grant sidebar access on refresh or explicit connect", async () => {
  const duet = { address: "https://claude.ai/messages", title: "Duet", ref: randomUUID() };
  const general = {
    address: "https://claude.ai/chat/" + randomUUID(),
    title: "Chat",
    ref: randomUUID(),
  };
  const starts: boolean[] = [];
  const native = nativeChats(
    {},
    undefined,
    "a".repeat(64),
    (_pin, resume, personal) => async (_, input, __, ___, only) => {
      if (input.action === "stop") return { stopped: true };
      if (input.action === "start") {
        starts.push(!!personal);
        if (!personal && !resume) throw Error("Claude grant required");
      }
      if (input.action === "windows") expect(only).toBe(true);
      return { chats: [duet, general] };
    },
  );
  const active = async () => true;
  await native.connect(() => true, active, "duet", true);
  expect(await native.list()).toEqual([expect.objectContaining({ address: duet.address })]);
  await expect(native.act(general.address, active)).rejects.toThrow("Refresh");
  await expect(native.connect(() => true, active, "claude")).rejects.toThrow(
    "Claude grant required",
  );
  expect(starts).toEqual([true, false]);
});
