import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { createInterface } from "node:readline";
import { z } from "zod";
import { editorPathForBundledExecutable } from "./delegated-workspace-edit.js";

export const windowInput = z.strictObject({
  action: z.enum([
    "start",
    "desktop",
    "windows",
    "select",
    "open",
    "snapshot",
    "screenshot",
    "capture_status",
    "record_start",
    "record_stop",
    "point",
    "press",
    "fill",
    "stop",
  ]),
  bundleId: z
    .string()
    .regex(/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/)
    .max(180)
    .optional(),
  ref: z.string().uuid().optional(),
  text: z.string().trim().min(1).max(4000).optional(),
});
type Input = z.infer<typeof windowInput>;
function desktopArgs(pin?: string) {
  return pin ? ["--desktop", pin] : [];
}
export function chatWindowBroker(
  target?: "dot" | "duet" | "claude" | "chatgpt",
  pin?: string,
  resume = false,
) {
  if (target === "dot") {
    if (!pin || !/^[a-f0-9]{64}$/.test(pin)) throw Error("Missing active coordinator anchor");
    return windowBroker(() => launch(pin, true, resume ? "dot-resume" : "dot-app"), null);
  }
  return windowBroker(() => launch(undefined, true, target), null);
}
export function claudeAppBroker(pin: string, resume = false, duetOnly = false) {
  if (!/^[a-f0-9]{64}$/.test(pin)) throw Error("Missing coordinator");
  const target = (duetOnly ? "duet" : "claude") + (resume ? "-resume" : "-app");
  return windowBroker(() => launch(pin, true, target), null);
}
async function launch(pin?: string, conversation = false, target?: string) {
  const editor = process.platform === "darwin" && editorPathForBundledExecutable(process.execPath);
  if (!editor) throw Error("Requires the macOS Neko Agent desktop build.");
  const file = editor.replace(/delegated-workspace-edit$/, "window-assist");
  const info = await lstat(file);
  if (!info.isFile() || info.mode & 0o022 || (await realpath(file)) !== file)
    throw Error("Invalid window helper");
  const args = conversation ? ["--conversation", ...(target ? [target] : [])] : desktopArgs(pin);
  return spawn(file, conversation && pin && target ? ["--" + target, pin] : args, {
    stdio: "pipe",
    env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin" },
  });
}
interface Session {
  owner: object;
  captureScope: "none" | "desktop" | "selected";
  recording?: boolean;
  child?: ChildProcessWithoutNullStreams;
  reply?: (data?: string) => void;
  timeout?: NodeJS.Timeout;
}
function validateRequest({ action, text, ref, bundleId }: Input) {
  if ((action === "open") !== Boolean(bundleId)) throw Error("Only open takes an app bundle ID");
  if ((action === "fill") !== (text !== undefined)) throw Error("Only fill takes non-empty text");
  if (["select", "press", "point", "fill"].includes(action) !== Boolean(ref))
    throw Error("Invalid window or control ref");
}
function catalogRequest(duetOnly: boolean, explicit?: boolean) {
  if (duetOnly) return { action: "duet" };
  return explicit ? { action: "windows", catalog: "explicit" } : { action: "windows" };
}
export function windowBroker(open = launch, timeout: number | null = 30 * 60_000) {
  let current: Session | undefined;
  function close(session: Session) {
    if (current !== session) return;
    current = undefined;
    clearTimeout(session.timeout);
    if (session.recording && session.child) {
      const child = session.child;
      child.stdin.end();
      const deadline = setTimeout(() => child.kill(), 15000);
      deadline.unref();
      child.once("exit", () => clearTimeout(deadline));
    } else session.child?.kill();
    session.reply?.();
  }
  return async (
    owner: object,
    input: Input,
    pin?: string,
    pause = false,
    duetOnly = false,
    explicitCatalog?: boolean,
  ) => {
    const parsed = windowInput.parse(input);
    const { action } = parsed;
    validateRequest(parsed);
    const starting = action === "start" || action === "desktop";
    if (action === "desktop" && !pin) throw Error("Missing active coordinator");
    if (starting) {
      if (current) throw Error("A window is already shared. Stop it first.");
      const session: Session = { owner, captureScope: action === "desktop" ? "desktop" : "none" };
      current = session;
      try {
        const child = await open(action === "desktop" ? pin : undefined);
        child.once("error", () => close(session));
        child.once("exit", () => close(session));
        child.stdin.on("error", () => close(session));
        if (current !== session) {
          child.kill();
          throw Error("Sharing cancelled");
        }
        session.child = child;
        createInterface({ input: child.stdout }).on("line", (line) => session.reply?.(line));
      } catch (error) {
        close(session);
        throw error;
      }
    }
    const session = current;
    if (!session || owner !== session.owner)
      throw Error("Start window sharing in this conversation first.");
    const capture = ["screenshot", "capture_status", "record_start", "record_stop"].includes(
      action,
    );
    if (capture && session.captureScope === "none")
      throw Error("No window was shared for screenshots or recording.");
    if (action === "stop" && !pause) {
      close(session);
      return { stopped: true };
    }
    if (!session.child || session.reply) throw Error("Window helper busy");
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      // This deadline covers a single RPC. Deferred captures acknowledge before waiting.
      const interactive = starting || capture;
      // System consent can cover the picker. Do not consume the share lease during setup.
      const rpcTimeout = interactive ? 90_000 : 8_000;
      const deadline = setTimeout(
        () => close(session),
        action === "start" ? 5 * 60_000 : rpcTimeout,
      );
      session.reply = (line) => {
        clearTimeout(deadline);
        session.reply = undefined;
        try {
          if (!line)
            throw Error("Window sharing ended. Verify any previous action before retrying.");
          const data = JSON.parse(line);
          if (data.error) throw Error(data.error);
          if (
            action === "record_start" &&
            (data.recording === "started" || data.capture === "waiting_for_permission")
          )
            session.recording = true;
          if (action === "record_stop") session.recording = false;
          if (
            action === "start" &&
            timeout !== null &&
            (data.windowCapture === "ready" ||
              data.windowCapture === "permission_required" ||
              data.windowCapture === "requires_macos_14")
          ) {
            session.captureScope = "selected";
          }
          // The permission picker has its own deadline. Start the grant after selection.
          if (starting && timeout !== null) {
            session.timeout = setTimeout(() => close(session), timeout);
            session.timeout.unref();
          }
          resolve(data);
          if (pause) close(session);
        } catch (error) {
          close(session);
          reject(error);
        }
      };
      if (!starting)
        session.child!.stdin.write(
          JSON.stringify(
            parsed.action === "windows" ? catalogRequest(duetOnly, explicitCatalog) : parsed,
          ) + "\n",
        );
    });
  };
}
export function windowImageResult(result: Record<string, unknown>) {
  const { jpeg, width, height } = result;
  if (
    typeof jpeg !== "string" ||
    !jpeg.startsWith("/9j/") ||
    jpeg.length > 2666668 ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height)
  )
    throw Error("Invalid Mac screenshot");
  return {
    content: [{ type: "image" as const, mimeType: "image/jpeg", data: jpeg }],
    structuredContent: { width, height },
  };
}
export const windowAssist = windowBroker();
