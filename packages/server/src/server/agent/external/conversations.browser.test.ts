import { chromium } from "@playwright/test";

import { randomUUID } from "node:crypto";
import { test, expect, onTestFinished } from "vitest";
import { createTempDir } from "../../../test-utils/temp-dir.js";
import { site, type ConversationContext } from "./conversations.js";
import { externalAgent } from "./dispatch.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";

test("only ordinary ChatGPT and Claude conversation paths qualify", () => {
  for (const url of [
    "https://chatgpt.com/dots/home",
    "https://claude.ai/duet/chan_12345678",
    "https://chatgpt.com.evil.test/c/aaaaaaaa",
    "http://chatgpt.com/c/aaaaaaaa",
  ])
    expect(site(url)).toBeUndefined();
});
test.each(["chatgpt", "claude"])(
  "shared %s list/read/send verifies the tab and preserves drafts",
  async (provider) => {
    const browser = await chromium.launch({ headless: true });
    onTestFinished(() => browser.close());
    const page = await browser.newPage();
    const home = await createTempDir("chat-");
    const active = async () => true;
    const chat = provider === "chatgpt";
    const url = (chat ? "https://chatgpt.com/c/" : "https://claude.ai/chat/") + randomUUID();
    await page.route("**/*", (r) =>
      r.fulfill({
        contentType: "text/html",
        body:
          "<main><div " +
          (chat ? 'data-message-author-role="assistant"' : 'class="font-claude-response"') +
          '>reply</div><div contenteditable="true" ' +
          (chat ? 'id="prompt-textarea"' : 'class="ProseMirror"') +
          "></div><button " +
          (chat ? 'data-testid="send-button"' : 'aria-label="Send Message"') +
          ' onclick="this.textContent+=1">send</button></main>',
      }),
    );
    await page.goto(url);
    const tab = { url, workspaceId: "w", browserId: "shared", title: "chosen" };
    const ctx: ConversationContext = {
      agentId: "sunny",
      workspaceId: "w",
      codexSocket: home + "/missing",
      broker: {
        execute: async ({ command }) => {
          if (command.command === "list_tabs")
            return {
              ok: true,
              requestId: "1",
              result: {
                command: "list_tabs",
                tabs: [
                  tab,
                  { ...tab, browserId: "agent-browser-1" },
                  { ...tab, workspaceId: "wrong" },
                ],
              },
            };
          if (command.command !== "evaluate") throw Error("unexpected");
          const value = await page.evaluate("(" + command.args.function + ")()");
          return {
            ok: true,
            requestId: "1",
            result: {
              command: "evaluate",
              browserId: command.args.browserId,
              truncated: false,
              resultJson: JSON.stringify(value),
            },
          };
        },
      } as ConversationContext["broker"],
    };
    const run = (params: Parameters<typeof externalAgent>[1]) =>
      externalAgent(home, params, createTestLogger(), active, undefined, ctx);
    const list = await run({ action: "conversations" });
    if (!("untrustedConversations" in list)) throw Error("Missing conversation list");
    expect(list.untrustedConversations).toHaveLength(1);
    const conversationId = list.untrustedConversations![0].conversationId;
    expect((await run({ action: "read", conversationId })).untrustedHistory).toMatchObject({
      messages: [{ role: "assistant", text: "reply" }],
    });
    const input = {
      action: "message" as const,
      conversationId,
      text: 'safe " literal',
      requestId: randomUUID(),
    };
    await expect(
      externalAgent(home, input, createTestLogger(), async () => false, undefined, ctx),
    ).rejects.toThrow("active coordinator");
    const editor = page.locator("[contenteditable]");
    await editor.fill("draft");
    expect(await run({ ...input, text: "other", requestId: randomUUID() })).toMatchObject({
      state: "busy",
    });
    expect(await editor.innerText()).toBe("draft");
    await editor.fill("");
    expect(await run(input)).toMatchObject({ state: "clicked" });
    expect(await run(input)).toMatchObject({ duplicate: true });
    expect(await editor.innerText()).toBe(input.text);
    expect(await page.locator("button").innerText()).toBe("send1");
    await page.goto(url + "-other");
    expect(await run({ ...input, text: "stale", requestId: randomUUID() })).toMatchObject({
      state: "changed",
    });
  },
);
