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
