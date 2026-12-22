import { z } from "zod";
import { chatWindowBroker, claudeAppBroker } from "../tools/window-assist.js";
const snapshot = z.object({
  address: z.string(),
  title: z.string(),
  controlAllowed: z.boolean(),
  minimized: z.boolean().optional(),
  backgroundInput: z.boolean().optional(),
  dialog: z.boolean().optional(),
  controls: z.array(
    z.object({
      role: z.string(),
      ref: z.string(),
      text: z.string(),
      canFill: z.boolean().optional(),
      canPress: z.boolean().optional(),
    }),
  ),
});
type Active = () => Promise<boolean>;
type Broker = ReturnType<typeof chatWindowBroker>;
interface Route {
  broker: Broker;
  title: string;
  address: string;
  writable: boolean;
  minimized?: boolean;
  anchor?: string;
  busy: boolean;
}
export function isLocalDot(address: string) {
  return /^neko-dot:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    address,
  );
}
const isDotAddress = (address: string) =>
  isLocalDot(address) || address.startsWith("https://chatgpt.com/dots/");
const isPersonalTarget = (target?: string): target is "dot" | "duet" =>
  target === "dot" || target === "duet";
const reuseScope = (target: string) => (target === "dot" ? "dot" : undefined);
const sessions = new WeakMap<object, Map<string, Route>>();
const requiresTarget = (target?: string, pin?: string) => !target && !!pin;
function missingClaudeChat(resume: boolean, stopped: boolean) {
  if (!resume) return "Claude connected. No matching sidebar chat. Check conversations.";
  if (stopped) return "Duet paused. Reconnect explicitly with connect_native.";
  return "Duet unavailable. Check the Claude window and Mac access.";
}
const paused = new WeakMap<object, string>();
const claudeSessions = new WeakMap<
  object,
  {
    pin: string;
    duetOnly: boolean;
    broker: Broker;
    busy: boolean;
    entries: Map<string, { address: string; title: string; ref: string }>;
  }
>();
const catalog = z.object({
  chats: z.array(
    z.object({
      address: z.string().regex(/^https:\/\/claude\.ai\/(messages|chat\/[a-f0-9-]{36})$/i),
      title: z.string(),
      ref: z.string().uuid(),
    }),
  ),
});
export function nativeChats(
  owner: object,
  open = chatWindowBroker,
  pin?: string,
  appBroker = claudeAppBroker,
) {
  const app = () => {
    const state = claudeSessions.get(owner);
    return state && state.pin === pin ? state : undefined;
  };
  function catalogSession(start: boolean, duetOnly: boolean) {
    let existing = app();
    if (existing?.busy) throw Error("Claude app busy");
    // An explicit sidebar connection must start its own grant handshake.
    if (existing?.duetOnly && !duetOnly) {
      if (!start) duetOnly = true;
      else {
        claudeSessions.delete(owner);
        void existing.broker(owner, { action: "stop" }).catch(() => undefined);
        existing = undefined;
      }
    }
    return { existing, duetOnly };
  }
  async function refreshClaude(
    start: boolean,
    requestedDuet = false,
  ): Promise<Array<{ address: string; title: string; writable: boolean }>> {
    if (!pin) throw Error("Missing coordinator");
    const { existing, duetOnly } = catalogSession(start, requestedDuet);
    const state = existing ?? {
      pin,
      duetOnly,
      broker: appBroker(pin, !start, duetOnly),
      busy: false,
      entries: new Map(),
    };
    claudeSessions.set(owner, state);
    state.busy = true;
    try {
      const data = await state.broker(
        owner,
        { action: existing ? "windows" : "start" },
        undefined,
        false,
        duetOnly,
        start && !duetOnly,
      );
      if (data.paused === true) {
        if (data.explicitPause === true) paused.set(owner, pin);
        claudeSessions.delete(owner);
        return [];
      }
      const catalogRows = catalog.parse(data).chats;
      const chats = duetOnly
        ? catalogRows.filter((item) => item.address === "https://claude.ai/messages")
        : catalogRows;
      if (duetOnly && chats.length > 1) throw Error("duet_ambiguous: Multiple Duet conversations");
      paused.delete(owner);
      if (!duetOnly) state.entries.clear();
      else state.entries.delete("https://claude.ai/messages");
      for (const item of chats) state.entries.set(item.address, item);
      return chats.map(({ address, title }) => ({
        address,
        title,
        writable: data.minimized !== true || (duetOnly && data.backgroundInput === true),
      }));
    } catch (error) {
      claudeSessions.delete(owner);
      await state.broker(owner, { action: "stop" }).catch(() => undefined);
      // A restarted app may leave a dead broker. Reopen only the catalog, never a write.
      if (existing) return refreshClaude(start, duetOnly);
      if (start || duetOnly) throw error;
      return [];
    } finally {
      state.busy = false;
    }
  }
  let records = sessions.get(owner);
  if (!records) {
    records = new Map();
    sessions.set(owner, records);
  }
  const routes = records;
  async function close(route: Route) {
    if (routes.get(route.address) === route) routes.delete(route.address);
    await route.broker(owner, { action: "stop" }).catch(() => undefined);
  }
  async function connect(
    valid: (url: string) => boolean,
    active: Active,
    target?: "dot" | "duet" | "chatgpt" | "claude",
    resume?: boolean,
  ) {
    if (!(await active())) throw Error("Coordinator changed");
    if (requiresTarget(target, pin)) throw Error("Specify nativeApp claude, duet, chatgpt or dot");
    if (["claude", "duet"].includes(target ?? "")) {
      if (pin) {
        const entries = await refreshClaude(!resume, target === "duet");
        if (!(await active())) throw Error("Coordinator changed");
        if (target === "claude" && entries.length)
          return { scope: "claude-app" as const, count: entries.length };
        const selected = entries.find((item) => valid(item.address));
        if (!selected) throw Error(missingClaudeChat(Boolean(resume), paused.get(owner) === pin));
        return selected.address;
      }
      if (open === chatWindowBroker) throw Error("Missing active coordinator anchor");
    }
    if (isPersonalTarget(target)) {
      const linked = (await list(reuseScope(target))).filter((item) => valid(item.address));
      if (!(await active())) throw Error("Coordinator changed");
      if (linked.length > 1) throw Error("Multiple personal conversations connected");
      if (linked.length === 1) return linked[0].address;
    }
    if (routes.size >= 8) throw Error("Disconnect an old chat first");
    const broker = open(target, pin, resume);
    try {
      const s = snapshot.parse(await broker(owner, { action: "start" }));
      if (!valid(s.address) || !(await active()))
        throw Error("Select an exact personal chat with a supported address");
      if (routes.has(s.address)) throw Error("Chat already connected");
      routes.set(s.address, {
        broker,
        address: s.address,
        anchor: pin,
        title: s.title,
        writable: s.controlAllowed,
        busy: false,
      });
      return s.address;
    } catch (error) {
      await broker(owner, { action: "stop" }).catch(() => undefined);
      throw error;
    }
  }
  async function inspect(route: Route) {
    if (route.anchor && route.anchor !== pin) throw Error("Coordinator changed");
    const s = snapshot.parse(await route.broker(owner, { action: "snapshot" }));
    if (s.address !== route.address) throw Error("Conversation changed");

    if (s.dialog)
      throw Error(
        "duet_dialog_open: Claude is showing a dialog over Duet. Check the dialog before reading or writing. Do not count it as a reply.",
      );
    route.minimized = s.minimized === true;
    const personal = route.address === "https://claude.ai/messages" || isDotAddress(route.address);
    route.writable =
      s.controlAllowed && (!route.minimized || (personal && s.backgroundInput === true));
    return s.controls;
  }
  async function list(scope?: "duet" | "dot") {
    const duetOnly = scope === "duet";
    const restore = pin && !claudeSessions.has(owner) && paused.get(owner) !== pin;
    const result =
      scope !== "dot" && (app() || restore) ? await refreshClaude(false, duetOnly) : [];
    for (const r of routes.values()) {
      if (r.anchor && r.anchor !== pin) continue;
      if (scope === "dot" && !isDotAddress(r.address)) continue;
      if (r.busy || (duetOnly && r.address !== "https://claude.ai/messages")) continue;
      r.busy = true;
      try {
        await inspect(r);
        result.push({ address: r.address, title: r.title, writable: r.writable });
      } catch {
        await close(r);
      } finally {
        r.busy = false;
      }
    }
    return result;
  }
  async function act(address: string, active: Active, text?: string) {
    const state = app();
    const entry = state?.entries.get(address);
    if (state && entry) {
      if (state.busy) throw Error("Claude app busy");
      state.busy = true;
      try {
        if (!(await active())) throw Error("Coordinator changed");
        const selected = await state.broker(owner, { action: "select", ref: entry.ref });
        if (selected.address !== address) throw Error("Claude conversation changed");
        return await perform(
          { ...entry, writable: true, broker: state.broker, busy: true },
          active,
          text,
        );
      } finally {
        state.busy = false;
      }
    }
    const r = routes.get(address);
    if (!r || r.busy) throw Error("Refresh connected conversations");
    r.busy = true;
    try {
      return await perform(r, active, text);
    } finally {
      r.busy = false;
    }
  }
  async function perform(r: Route, active: Active, text?: string) {
    const controls = await inspect(r);
    if (!(await active())) throw Error("Coordinator changed");
    if (!text && !controls.some((c) => c.role === "AXStaticText" && c.text.trim()))
      throw Error("Conversation text unavailable. The app may be minimized or still loading.");
    if (!text)
      return {
        state: "read",
        untrustedVisibleText: controls
          .filter((c) => c.role === "AXStaticText")
          .slice(-30)
          .map((c) => c.text),
      };
    const fields = controls.filter((c) => c.canFill && c.role === "AXTextArea");
    if (!r.writable || fields.length !== 1) return { state: "not_sent" };
    const initiallyMinimized = r.minimized;
    const fill = await r.broker(owner, { action: "fill", ref: fields[0].ref, text });
    if (fill.filled !== true) return { state: "check_draft", reason: "input_not_confirmed" };
    // Electron can replace the microphone with Send after the AX write returns.
    // Refresh controls only. Never repeat a fill or a press.
    let sendRef: string | undefined;
    for (const delay of [0, 80, 160, 320, 480, 640, 800]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (!(await active())) return { state: "check_draft", reason: "coordinator_changed" };
      const buttons = (await inspect(r)).filter(
        (c) =>
          c.role === "AXButton" &&
          ["Send", "Send message", "Send Message", "메시지 보내기", "보내기"].includes(c.text),
      );
      if (!r.writable || r.minimized !== initiallyMinimized)
        return { state: "check_draft", reason: "window_state_changed" };
      if (buttons.length > 1) return { state: "check_draft", reason: "ambiguous_send" };
      if (buttons[0]?.canPress) {
        sendRef = buttons[0].ref;
        break;
      }
    }
    if (!sendRef) return { state: "check_draft", reason: "send_not_ready" };
    if (!(await active())) return { state: "check_draft", reason: "coordinator_changed" };
    const pressed = await r.broker(owner, { action: "press", ref: sendRef });
    return { state: pressed.pressed === sendRef ? "clicked" : "unknown" };
  }
  async function disconnect(address: string) {
    const state = app();
    if (state?.entries.has(address)) {
      if (state.busy) throw Error("Claude app busy");
      claudeSessions.delete(owner);
      paused.set(owner, state.pin);
      await state.broker(owner, { action: "stop" }, undefined, true);
      return;
    }
    const route = routes.get(address);
    if (route?.anchor && route.anchor !== pin) throw Error("Coordinator changed");
    if (!route || route.busy) throw Error("Refresh connected conversations");
    if (pin && isDotAddress(address)) {
      routes.delete(address);
      await route.broker(owner, { action: "stop" }, undefined, true);
      return;
    }
    await close(route);
  }
  function hasDot(matches: (address: string) => boolean) {
    return Array.from(routes.keys()).some((address) => isDotAddress(address) && matches(address));
  }
  return { connect, list, act, disconnect, hasDot };
}
