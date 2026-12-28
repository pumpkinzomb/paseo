import type {
  BrowserAutomationCommand,
  BrowserAutomationResult,
} from "@getpaseo/protocol/browser-automation/rpc-schemas";
import { randomUUID } from "node:crypto";

export function chromeControl(site: string) {
  let pending: { id: string; take: () => unknown; finish: (data: unknown) => void } | undefined;
  let stopped = false;
  function snapshotResult(
    browserId: string,
    data: Record<string, unknown>,
  ): BrowserAutomationResult | null {
    if (
      typeof data.snapshot !== "string" ||
      data.snapshot.length > 80000 ||
      typeof data.title !== "string" ||
      typeof data.count !== "number" ||
      !Number.isInteger(data.count) ||
      data.count < 0 ||
      data.count > 200
    )
      return null;
    return {
      command: "snapshot",
      browserId,
      url: site,
      title: data.title.slice(0, 180),
      format: "aria-yaml",
      snapshot: data.snapshot,
      truncated: data.truncated === true,
      stats: {
        nodeCount: data.count + 1,
        refCount: data.count,
        textLength: data.snapshot.length,
      },
    };
  }
  function request(task: { command: string; ref?: string; value?: string }) {
    const id = randomUUID(),
      deadline = Date.now() + 5000;
    let dispatched = false;
    let complete!: (value: unknown) => void;
    const response = new Promise<unknown>((resolve) => {
      complete = resolve;
    });
    const timer = setTimeout(() => {
      if (pending?.id === id) pending.finish(null);
    }, 5000);
    const finish = (data: unknown) => {
      if (pending?.id !== id) return;
      clearTimeout(timer);
      pending = undefined;
      complete(dispatched && Date.now() < deadline ? data : null);
    };
    pending = {
      id,
      finish,
      take() {
        if (dispatched || Date.now() >= deadline) return null;
        dispatched = true;
        return { id, task: { ...task, deadline }, deadline };
      },
    };
    return response;
  }
  return {
    take: () => pending?.take(),
    stop() {
      stopped = true;
      pending?.finish(null);
    },
    reply(id: string, data: unknown) {
      if (!pending || pending.id !== id) return false;
      pending.finish(data);
      return true;
    },
    async execute(action: BrowserAutomationCommand): Promise<BrowserAutomationResult | null> {
      if (stopped || pending) return null;
      if (!supported(action)) return null;
      const browserId = action.args.browserId;
      const ref = action.command === "snapshot" ? undefined : action.args.ref;
      if (action.command !== "snapshot" && !ref) return null;
      let value: string | undefined;
      if (action.command === "fill") value = action.args.value;
      if (action.command === "type") value = action.args.text;
      if (value && value.length > 32000) return null;
      const result = await request({ command: action.command, ref, value });
      if (!result || typeof result !== "object" || stopped) return null;
      const data = result as Record<string, unknown>;
      if (action.command === "snapshot") return snapshotResult(browserId, data);
      if (!ref || data.ok !== true) return null;
      return { command: action.command, browserId, ref };
    },
  };
}

function supported(
  action: BrowserAutomationCommand,
): action is Extract<
  BrowserAutomationCommand,
  { command: "snapshot" | "click" | "fill" | "type" }
> {
  if (action.command === "click")
    return (
      action.args.button === "left" && !action.args.doubleClick && !action.args.modifiers.length
    );
  return action.command === "snapshot" || action.command === "type" || action.command === "fill";
}
