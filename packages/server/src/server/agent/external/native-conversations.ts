import { z } from "zod";
import { chatWindowBroker } from "../tools/window-assist.js";
const snapshot = z.object({
  address: z.string(),
  title: z.string(),
  controlAllowed: z.boolean(),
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
  busy: boolean;
}
const sessions = new WeakMap<object, Map<string, Route>>();
export function nativeChats(owner: object, open = chatWindowBroker) {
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
  ) {
    if (!(await active())) throw Error("Coordinator changed");
    if (target === "dot" || target === "duet") {
      const linked = (await list()).filter((item) => valid(item.address));
      if (linked.length === 1 && (await active())) return linked[0].address;
    }
    if (routes.size >= 8) throw Error("Disconnect an old chat first");
    const broker = open(target);
    try {
      const s = snapshot.parse(await broker(owner, { action: "start" }));
      if (!valid(s.address) || !(await active()))
        throw Error("Select an exact personal chat with a supported address");
      if (routes.has(s.address)) throw Error("Chat already connected");
      routes.set(s.address, {
        broker,
        address: s.address,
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
    const s = snapshot.parse(await route.broker(owner, { action: "snapshot" }));
    if (s.address !== route.address) throw Error("Conversation changed");
    return s.controls;
  }
  async function list() {
    const result = [];
    for (const r of routes.values()) {
      if (r.busy) continue;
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
    const r = routes.get(address);
    if (!r || r.busy) throw Error("Refresh connected conversations");
    r.busy = true;
    try {
      const controls = await inspect(r);
      if (!(await active())) throw Error("Coordinator changed");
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
      const fill = await r.broker(owner, { action: "fill", ref: fields[0].ref, text });
      if (fill.filled !== true) return { state: "check_draft" };
      const buttons = (await inspect(r)).filter(
        (c) =>
          c.canPress &&
          c.role === "AXButton" &&
          ["Send", "Send message", "Send Message", "메시지 보내기", "보내기"].includes(c.text),
      );
      if (buttons.length !== 1 || !(await active())) return { state: "check_draft" };
      const pressed = await r.broker(owner, { action: "press", ref: buttons[0].ref });
      return { state: pressed.pressed === buttons[0].ref ? "clicked" : "unknown" };
    } finally {
      r.busy = false;
    }
  }
  async function disconnect(address: string) {
    const route = routes.get(address);
    if (!route || route.busy) throw Error("Refresh connected conversations");
    await close(route);
  }
  return { connect, list, act, disconnect };
}
