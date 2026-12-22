import { withDotCli, validateDotText } from "./dot-cli.js";
import { personalSite } from "@getpaseo/protocol/personal-chat";
import { dotAction, dotRoute } from "./dot-events.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { isAgentBrowserId } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type { BrowserToolsBroker } from "../../browser-tools/broker.js";
import { withCodexRpc, codexMessage } from "./transports.js";
import { transact } from "./registry.js";

import { isLocalDot, type nativeChats } from "./native-conversations.js";
export interface ConversationContext {
  native?: ReturnType<typeof nativeChats>;
  broker?: Pick<BrowserToolsBroker, "execute"> | null;
  workspaceId?: string;
  agentId: string;
  cwd?: string;
  codexSocket?: string;
}
interface Choice {
  provider: "chatgpt" | "claude" | "codex" | "dot" | "duet";
  title: string;
  address: string;
  browserId?: string;
  native?: boolean;
  events?: boolean;
  writable?: boolean;
}
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
function idFor(c: Choice) {
  return digest(JSON.stringify([c.provider, c.address, c.browserId]));
}
export function site(url: string) {
  const personal = personalSite(url);
  if (personal) return personal;
  if (/^https:\/\/chatgpt\.com\/c\/[a-zA-Z0-9_-]{8,100}\/?$/.test(url)) return "chatgpt";
  if (/^https:\/\/claude\.ai\/chat\/[a-f0-9-]{36}\/?$/i.test(url)) return "claude";
}
async function webChoices(ctx: ConversationContext): Promise<Choice[]> {
  const { broker, codexSocket: _socket, native: _native, ...scope } = ctx;
  if (!broker || !scope.workspaceId) throw Error("Browser unavailable");
  const r = await broker.execute({ ...scope, command: { command: "list_tabs", args: {} } });
  if (!r.ok || r.result.command !== "list_tabs") throw Error("Browser unavailable");
  return r.result.tabs.flatMap((tab) => {
    const provider = site(tab.url);
    if (
      !provider ||
      isAgentBrowserId(tab.browserId) ||
      (tab.workspaceId && tab.workspaceId !== scope.workspaceId)
    )
      return [];
    return [
      { provider, address: tab.url, title: tab.title.slice(0, 150), browserId: tab.browserId },
    ];
  });
}
export async function directChats(ctx?: ConversationContext) {
  if (!ctx?.broker || !ctx.workspaceId) return { sharedTabs: "unavailable", direct: [] };
  try {
    const tabs = await webChoices(ctx);
    return {
      sharedTabs: "checked",
      direct: tabs
        .filter((c) => c.provider === "dot" || c.provider === "duet")
        .map((c) => ({ provider: c.provider, untrustedTitle: c.title, conversationId: idFor(c) })),
    };
  } catch {
    return { sharedTabs: "unavailable", direct: [] };
  }
}
export async function codexChoices(socket?: string): Promise<Choice[]> {
  return withCodexRpc(async (request) => {
    const page = z
      .object({
        data: z.array(
          z.object({ id: z.string(), name: z.string().nullish(), preview: z.string().optional() }),
        ),
      })
      .parse(await request("thread/list", { limit: 100, archived: false }, 5000));
    return page.data

      .map((t) => ({
        provider: "codex" as const,
        address: t.id,
        title: (t.name || t.preview || t.id).slice(0, 150),
      }));
  }, socket);
}
async function codexRead(threadId: string, socket?: string) {
  const item = z.object({
    type: z.string(),
    text: z.string().optional(),
    content: z.array(z.unknown()).optional(),
  });
  return withCodexRpc(async (request) => {
    const page = z
      .object({ data: z.array(z.object({ items: z.array(item) })) })
      .parse(
        await request(
          "thread/turns/list",
          { threadId, sortDirection: "desc", limit: 10, itemsView: "full" },
          8000,
        ),
      );
    return page.data
      .toReversed()
      .flatMap((t) => t.items)
      .filter((i) => ["userMessage", "agentMessage"].includes(i.type))
      .map((i) => ({
        role: i.type,
        text: (
          i.text ??
          i.content
            ?.flatMap((x) => {
              const c = z.object({ type: z.literal("text"), text: z.string() }).safeParse(x);
              return c.success ? [c.data.text] : [];
            })
            .join(" ") ??
          ""
        ).slice(-2000),
      }))
      .slice(-10);
  }, socket);
}
// Fixed browser operation. A title, selector or script supplied by the model is never executed.
export function pageAction(url: string, message?: string) {
  return `async () => {
 const expected = ${JSON.stringify(url)}, text=${JSON.stringify(message) ?? "null"};
 const current=()=>location.href===expected&&window===window.top;
 if(!current())return {state:"changed"};
 if(text===null){
 const nodes=document.querySelectorAll('[data-message-author-role="user"],[data-message-author-role="assistant"],[data-testid="user-message"],.font-claude-response');
 const messages=Array.from(nodes).filter(n=>n.getClientRects().length).slice(-10).map(n=>({role:n.matches('[data-message-author-role="user"],[data-testid="user-message"]')?"user":"assistant",text:n.innerText.slice(-1500)}));
 return {state:messages.length?"read":"unavailable",messages};
 }
 const visible=s=>Array.from(document.querySelectorAll(s)).filter(n=>n.getClientRects().length);
 const duet=${site(url) === "duet"}, dot=${site(url) === "dot"};
 const editors=visible(duet?'textarea[aria-label^="Message"],textarea[placeholder^="Message"]':dot?'div.ProseMirror[contenteditable="true"][aria-label="Message"]':'#prompt-textarea[contenteditable="true"],div.ProseMirror[contenteditable="true"]');
 const value=e=>duet?e.value:e.innerText;
 if(editors.length!==1||value(editors[0]).trim()||visible('[data-testid="stop-button"],[aria-label="Stop response"]').length)return {state:"busy"};
 const el=editors[0];
 if(el.closest('form,fieldset')?.querySelector('[data-testid*="attachment"],[data-testid*="file-thumbnail"]'))return {state:"busy"};
 el.focus();
 if(!current()||document.activeElement!==el||value(el).trim())return {state:"changed"};
 if(!document.execCommand("insertText",false,text))return {state:"not_sent"};
 await new Promise(resolve=>setTimeout(resolve,250));
 const buttons=visible(duet||dot?'button[aria-label="Send"]':'button[data-testid="send-button"],button[aria-label="Send message"],button[aria-label="Send Message"],button[aria-label="메시지 보내기"]');
 if(!current()||!el.isConnected||value(el).trim()!==text.trim()||buttons.length!==1||buttons[0].disabled||buttons[0].getAttribute("aria-disabled")==="true")return {state:"check_draft"};
 buttons[0].click();
 return {state:"clicked"};
 }`;
}
async function webAction(ctx: ConversationContext, c: Choice, message?: string) {
  const { broker, codexSocket: _socket, native: _native, ...scope } = ctx;
  if (!broker || !c.browserId) throw Error("Missing browser");
  const result = await broker.execute({
    ...scope,
    command: {
      command: "evaluate",
      args: { browserId: c.browserId, function: pageAction(c.address, message) },
    },
  });
  if (!result.ok || result.result.command !== "evaluate" || result.result.truncated)
    throw Error("Verify the selected tab");
  return z
    .object({
      state: z.enum([
        "read",
        "changed",
        "busy",
        "unavailable",
        "not_sent",
        "check_draft",
        "clicked",
      ]),
      messages: z.array(z.object({ role: z.string(), text: z.string() })).optional(),
    })
    .parse(JSON.parse(result.result.resultJson));
}

export function nativeSite(url: string) {
  if (isLocalDot(url)) return "dot";
  return url === "https://claude.ai/messages" || url === "https://claude.ai/messages/"
    ? "duet"
    : site(url);
}
async function nativeChoices(ctx?: ConversationContext, scope?: "dot" | "duet"): Promise<Choice[]> {
  const list = (await ctx?.native?.list(scope)) ?? [];
  return list.flatMap((item) => {
    const provider = nativeSite(item.address);
    return provider
      ? [{ provider, ...item, native: true, browserId: "native:" + item.address }]
      : [];
  });
}
export async function nativeList(ctx?: ConversationContext) {
  return (await nativeChoices(ctx)).map((c) => ({
    provider: c.provider,
    untrustedTitle: c.title,
    conversationId: idFor(c),
    writable: c.writable,
  }));
}
async function appAction(
  home: string,
  ctx: ConversationContext,
  c: Choice,
  active: () => Promise<boolean>,
  text?: string,
  requestId?: string,
) {
  if (c.events) return dotAction(home, c.address, active, text, requestId);
  if (c.native && ctx.native) return ctx.native.act(c.address, active, text);
  return webAction(ctx, c, text);
}
async function connectNative(
  ctx: ConversationContext,
  target: "claude" | "duet" | "chatgpt" | "dot" | undefined,
  active: () => Promise<boolean>,
) {
  if (!ctx.native) throw Error("Native Mac app connection unavailable");

  const address = await ctx.native.connect(
    (url) => (target ? nativeSite(url) === target : !!nativeSite(url)),
    active,
    target,
  );
  if (typeof address !== "string") {
    return {
      connected: true,
      provider: "claude",
      ...address,
      conversations: await nativeList(ctx),
    };
  }
  return {
    connected: true,
    provider: nativeSite(address),
    conversationId: idFor({
      address,
      provider: nativeSite(address)!,
      title: "",
      native: true,
      browserId: "native:" + address,
    }),
  };
}
async function personalChoices(ctx: ConversationContext, provider: "dot" | "duet") {
  const [native, shared] = await Promise.allSettled([
    nativeChoices(ctx, provider),
    webChoices(ctx),
  ]);
  const tabs =
    shared.status === "fulfilled" ? shared.value.filter((c) => c.provider === provider) : [];
  if (native.status === "rejected" && !tabs.length) throw native.reason;
  return {
    choices: [
      ...(native.status === "fulfilled" ? native.value.filter((c) => c.provider === provider) : []),
      ...tabs,
    ],
    availability: { webAvailable: shared.status === "fulfilled" },
  };
}
async function discoverChoices(
  ctx: ConversationContext,
  input: { action: string; nativeApp?: string; conversationId?: string },
) {
  if (input.action === "conversations" && (input.nativeApp === "dot" || input.nativeApp === "duet"))
    return personalChoices(ctx, input.nativeApp);
  const address = "https://claude.ai/messages";
  const duetId = idFor({
    provider: "duet",
    address,
    title: "",
    native: true,
    browserId: "native:" + address,
  });
  if (input.action !== "conversations" && input.conversationId === duetId)
    return { choices: await nativeChoices(ctx, "duet"), availability: {} };
  const dotOnly =
    input.action !== "conversations" &&
    input.conversationId &&
    ctx.native?.hasDot(
      (url) =>
        idFor({ provider: "dot", address: url, title: "", browserId: "native:" + url }) ===
        input.conversationId,
    );
  if (dotOnly) return { choices: await nativeChoices(ctx, "dot"), availability: {} };
  const [web, codex] = await Promise.allSettled([webChoices(ctx), codexChoices(ctx.codexSocket)]);
  const tabs = web.status === "fulfilled" ? web.value : [];
  if (input.conversationId && tabs.some((tab) => idFor(tab) === input.conversationId))
    return { choices: tabs, availability: { webAvailable: true } };
  const choices = [
    ...(await nativeChoices(ctx)),
    ...(web.status === "fulfilled" ? web.value : []),
    ...(codex.status === "fulfilled" ? codex.value : []),
  ];
  return {
    choices,
    availability: {
      webAvailable: web.status === "fulfilled",
      codexAvailable: codex.status === "fulfilled",
    },
  };
}

async function allChoices(
  home: string,
  ctx: ConversationContext,
  input: Parameters<typeof discoverChoices>[1],
) {
  const events = input.nativeApp && input.nativeApp !== "dot" ? undefined : await dotRoute(home);
  const direct = events && input.conversationId === idFor(events);
  const { choices, availability } = direct
    ? { choices: [] as Choice[], availability: {} }
    : await discoverChoices(ctx, input);
  if (events) choices.push(events);
  return { choices, availability };
}
async function resolveConversationChoices(
  home: string,
  ctx: ConversationContext,
  input: Parameters<typeof discoverChoices>[1],
  active: () => Promise<boolean>,
) {
  const { choices, availability } = await allChoices(home, ctx, input);
  if (!(await active())) throw Error("Coordinator changed");
  // A transient catalog failure can hide a valid ID. Retry discovery only for
  // reads. Never change the selected ID, rerun a send or guess from a title.
  if (
    input.action === "read" &&
    "codexAvailable" in availability &&
    input.conversationId &&
    !choices.some((item) => idFor(item) === input.conversationId)
  ) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (!(await active())) throw Error("Coordinator changed");
    // Only this catalog was queried. A vanished personal route must never
    // trigger discovery of a different native app.
    const entries = await codexChoices(ctx.codexSocket);
    const selected = entries.find((item) => idFor(item) === input.conversationId);
    if (selected) choices.push(selected);
    if (!(await active())) throw Error("Coordinator changed");
  }
  if (input.action === "conversations" && input.nativeApp)
    return { choices: choices.filter((item) => item.provider === input.nativeApp), availability };
  return { choices, availability };
}

interface ConversationInput {
  action: string;
  nativeApp?: "dot" | "duet" | "chatgpt" | "claude";
  transport?: "dot-cli" | "cli" | "native" | "preferred";
  conversationId?: string;
  text?: string;
  requestId?: string;
}
async function dotCliAction(
  home: string,
  ctx: ConversationContext,
  input: ConversationInput,
  active: () => Promise<boolean>,
) {
  if (input.nativeApp !== "dot" || !["read", "message"].includes(input.action))
    throw Error("Invalid Dot CLI request");
  if (input.action === "message") {
    if (!input.conversationId || !input.requestId || !input.text)
      throw Error("Read Dot first, then supply its ID, text and requestId");
    validateDotText(input.text);
  }
  return withDotCli(
    JSON.stringify([home, ctx.agentId]),
    input.conversationId,
    active,
    async ({ id, title, history, send }) => {
      if (input.action === "read")
        return {
          provider: "dot",
          transport: input.transport,
          conversationId: id,
          untrustedTitle: title,
          untrustedHistory: history,
        };
      const choice: Choice = {
        provider: "dot",
        address: "dot-cli:primary",
        title,
        browserId: "dot-cli",
      };
      return sendConversation(home, ctx, choice, input, active, send);
    },
  );
}
export async function conversationAction(
  home: string,
  ctx: ConversationContext,
  input: ConversationInput,
  active: () => Promise<boolean>,
) {
  if (["dot-cli", "cli"].includes(String(input.transport)))
    return dotCliAction(home, ctx, input, active);
  if (input.action === "connect_native") {
    return connectNative(ctx, input.nativeApp, active);
  }
  if (
    ["read", "message"].includes(input.action) &&
    (input.nativeApp === "dot" || input.nativeApp === "duet")
  ) {
    if (input.action === "message" && (!input.conversationId || !input.requestId || !input.text))
      throw Error(
        "Read the native conversation first. Supply its conversationId, text and stable requestId.",
      );
    const choice = await personalSession(ctx, input.nativeApp, active, input.conversationId);
    if (input.action === "read") {
      const untrustedHistory = await appAction(home, ctx, choice, active);
      if (!(await active())) throw Error("Coordinator changed");
      return {
        provider: choice.provider,
        transport: "native",
        conversationId: idFor(choice),
        untrustedHistory,
      };
    }
    return sendConversation(home, ctx, choice, input, active);
  }
  const { choices, availability } = await resolveConversationChoices(home, ctx, input, active);
  if (input.action === "conversations")
    return {
      untrustedConversations: choices.map((c) => ({
        provider: c.provider,
        title: c.title,
        ...(c.browserId && !c.native && !c.events ? { transport: "shared-browser" } : {}),
        ...(c.events ? { transport: "mcp-events", writable: true } : {}),
        ...(c.native ? { transport: "native", writable: c.writable } : {}),
        conversationId: idFor(c),
      })),
      ...availability,
    };
  const c = choices.find((x) => idFor(x) === input.conversationId);
  if (!c)
    throw Error(
      "conversation_not_listed: Refresh conversations and recheck the exact conversationId",
    );
  if (input.action === "disconnect_native") {
    if (!ctx.native || !c.native) throw Error("Choose a native session");
    await ctx.native.disconnect(c.address);
    return { disconnected: true };
  }
  if (input.action === "read") {
    const untrustedHistory =
      c.provider === "codex"
        ? await codexRead(c.address, ctx.codexSocket)
        : await appAction(home, ctx, c, active);
    if (!(await active())) throw Error("Coordinator changed");
    return { untrustedHistory };
  }
  return sendConversation(home, ctx, c, input, active);
}

// Resolve only the named personal app. A fresh coordinator session may have
// lost its in-memory broker, but must never retarget an existing instruction.
async function personalSession(
  ctx: ConversationContext,
  provider: "dot" | "duet",
  active: () => Promise<boolean>,
  expectedId?: string,
): Promise<Choice> {
  if (!ctx.native) throw Error("Native Mac app connection unavailable");
  const address = await ctx.native.connect(
    (url) => nativeSite(url) === provider,
    active,
    provider,
    true,
  );
  if (typeof address !== "string" || nativeSite(address) !== provider)
    throw Error("Personal conversation unavailable");
  const choice: Choice = {
    provider,
    address,
    title: "",
    native: true,
    browserId: "native:" + address,
  };
  if (expectedId && expectedId !== idFor(choice))
    throw Error("Native conversation changed. Read the requested conversation again.");
  if (!(await active())) throw Error("Coordinator changed");
  return choice;
}

async function sendConversation(
  home: string,
  ctx: ConversationContext,
  c: Choice,
  input: { action: string; requestId?: string; text?: string },
  active: () => Promise<boolean>,
  cliSend?: (text: string) => Promise<{ state: string }>,
) {
  const { requestId, text } = input;
  if (!requestId || !text || input.action !== "message")
    throw Error("Supply an explicit instruction and stable requestId");
  const hash = digest(JSON.stringify([idFor(c), text]));
  const prior = transact(home, (db) => {
    db.exec(
      "CREATE TABLE IF NOT EXISTS conversation_sends(id TEXT PRIMARY KEY,hash TEXT,state TEXT,created INTEGER)",
    );
    const old = db.prepare("SELECT hash,state FROM conversation_sends WHERE id=?").get(requestId);
    if (old) {
      if (old.hash !== hash) throw Error("Request id already used");
      return String(old.state);
    }
    const now = Date.now();
    if (
      db
        .prepare("SELECT 1 FROM conversation_sends WHERE hash=? AND created>?")
        .get(hash, now - 60000)
    )
      throw Error("Recent duplicate. Read the conversation first.");
    db.prepare("INSERT INTO conversation_sends VALUES(?,?,?,?)").run(
      requestId,
      hash,
      "unknown",
      now,
    );
    return null;
  });
  if (prior) return { state: prior, duplicate: true };
  let receipt;
  if (cliSend) receipt = await cliSend(text);
  else
    receipt =
      c.provider === "codex"
        ? await withCodexRpc(
            async (request) =>
              codexMessage(
                {
                  request: async (method, params, timeout) => {
                    if (!(await active())) throw Error("Coordinator changed");
                    return request(method, params, timeout);
                  },
                },
                c.address,
                text,
              ),
            ctx.codexSocket,
          )
        : await appAction(home, ctx, c, active, text, requestId);
  transact(home, (db) =>
    db.prepare("UPDATE conversation_sends SET state=? WHERE id=?").run(receipt.state, requestId),
  );
  if (!(await active())) throw Error("Coordinator changed");
  return {
    state: receipt.state,
    ...("reason" in receipt && typeof receipt.reason === "string"
      ? { reason: receipt.reason }
      : {}),
  };
}
