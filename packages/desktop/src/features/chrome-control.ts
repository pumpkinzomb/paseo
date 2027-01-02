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
      ...(typeof data.windowPressRef === "string" && /^@e[0-9]+$/.test(data.windowPressRef)
        ? { windowPressRef: data.windowPressRef }
        : {}),
      truncated: data.truncated === true,
      stats: {
        nodeCount: data.count + 1,
        refCount: data.count,
        textLength: data.snapshot.length,
      },
    };
  }
  function request(task: {
    command: string;
    windowPress?: Extract<BrowserAutomationCommand, { command: "snapshot" }>["args"]["windowPress"];
    key?: string;
    ref?: string;
    value?: string;
    frameId?: string;
    x?: number;
    y?: number;
    deltaX?: number;
    deltaY?: number;
  }) {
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
  function succeeded(data: unknown) {
    return !stopped && !!data && typeof data === "object" && "ok" in data && data.ok === true;
  }
  function panelResult(data: unknown) {
    if (!succeeded(data)) return false;
    const response = data as Record<string, unknown>;
    if (typeof response.editor !== "string") return true;
    if (!/^[a-f0-9-]{36}$/.test(response.editor)) return false;
    if (typeof response.text !== "string") return response.editor;
    if (response.text.length > 32000) return false;
    return {
      id: response.editor,
      text: response.text,
      multiline: response.multiline === true,
      button: response.button === true,
    };
  }
  return {
    take: () => pending?.take(),
    async panel(frameId: string, x: number, y: number, deltaY?: number) {
      if (
        stopped ||
        pending ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        x < 0 ||
        x >= 1 ||
        y < 0 ||
        y >= 1 ||
        (deltaY !== undefined && (!Number.isFinite(deltaY) || Math.abs(deltaY) > 1200))
      )
        return false;
      const data = await request({ command: "panel", frameId, x, y, deltaY });
      return panelResult(data);
    },
    async panelKey(target: unknown) {
      if (stopped || pending || !target || typeof target !== "object") return false;
      const { key, frameId, ref, value } = target as Record<string, unknown>;
      if (
        typeof key !== "string" ||
        !["nextField", "previousField", "enter", "escape", "find", "previous", "reload"].includes(
          key,
        )
      )
        return false;
      if (typeof frameId !== "string" || !/^[a-f0-9-]{36}$/.test(frameId)) return false;
      if (ref !== undefined && (typeof ref !== "string" || !/^[a-f0-9-]{36}$/.test(ref)))
        return false;
      if (value !== undefined && (typeof value !== "string" || value.length > 32000)) return false;
      return panelResult(await request({ command: "panelKey", key, frameId, ref, value }));
    },
    async panelText(ref: unknown, value: unknown) {
      if (
        stopped ||
        pending ||
        typeof ref !== "string" ||
        !/^[a-f0-9-]{36}$/.test(ref) ||
        typeof value !== "string" ||
        value.length > 32000
      )
        return false;
      return succeeded(await request({ command: "panelText", ref, value }));
    },
    pause() {
      pending?.finish(null);
    },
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
      if (action.command === "scroll") {
        const { browserId, ref, deltaX, deltaY } = action.args;
        const data = await request({ command: "scroll", ref, deltaX, deltaY });
        if (!succeeded(data)) return null;
        return { command: "scroll", browserId, ref, deltaX, deltaY };
      }
      if (!supported(action)) return null;
      const browserId = action.args.browserId;
      const ref = action.command === "snapshot" ? undefined : action.args.ref;
      if (action.command !== "snapshot" && !ref) return null;
      let value: string | undefined;
      if (action.command === "fill") value = action.args.value;
      if (action.command === "type") value = action.args.text;
      if (value && value.length > 32000) return null;
      const result = await request({
        command: action.command,
        ref,
        value,
        ...(action.command === "snapshot" ? { windowPress: action.args.windowPress } : {}),
      });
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
