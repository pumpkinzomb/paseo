import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { createInterface } from "node:readline";
import { z } from "zod";
import { editorPathForBundledExecutable } from "./delegated-workspace-edit.js";

export const windowInput = z.strictObject({
  action: z.enum(["start", "snapshot", "point", "press", "stop"]),
  ref: z.string().uuid().optional(),
});
type Input = z.infer<typeof windowInput>;
async function launch() {
  const editor = process.platform === "darwin" && editorPathForBundledExecutable(process.execPath);
  if (!editor) throw Error("Requires the macOS Neko Agent desktop build.");
  const file = editor.replace(/delegated-workspace-edit$/, "window-assist");
  const info = await lstat(file);
  if (!info.isFile() || info.mode & 0o022 || (await realpath(file)) !== file)
    throw Error("Invalid window helper");
  return spawn(file, [], { stdio: "pipe", env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin" } });
}
interface Session {
  owner: object;
  child?: ChildProcessWithoutNullStreams;
  reply?: (data?: string) => void;
  timeout?: NodeJS.Timeout;
}
export function windowBroker(open = launch) {
  let current: Session | undefined;
  function close(session: Session) {
    if (current !== session) return;
    current = undefined;
    clearTimeout(session.timeout);
    session.child?.kill();
    session.reply?.();
  }
  return async (owner: object, input: Input) => {
    const { action, ref } = windowInput.parse(input);
    if ((action === "press" || action === "point") !== Boolean(ref))
      throw Error("Only press and point require a current control ref.");
    if (action === "start") {
      if (current) throw Error("A window is already shared. Stop it first.");
      const session: Session = { owner };
      current = session;
      try {
        const child = await open();
        child.once("error", () => close(session));
        child.once("exit", () => close(session));
        child.stdin.on("error", () => close(session));
        if (current !== session) {
          child.kill();
          throw Error("Sharing cancelled");
        }
        session.child = child;
        session.timeout = setTimeout(() => close(session), 300000);
        session.timeout.unref();
        createInterface({ input: child.stdout }).on("line", (line) => session.reply?.(line));
      } catch (error) {
        close(session);
        throw error;
      }
    }
    const session = current;
    if (!session || owner !== session.owner)
      throw Error("Start window sharing in this conversation first.");
    if (action === "stop") {
      close(session);
      return { stopped: true };
    }
    if (!session.child || session.reply) throw Error("Window helper busy");
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const deadline = setTimeout(() => close(session), action === "start" ? 90000 : 8000);
      session.reply = (line) => {
        clearTimeout(deadline);
        session.reply = undefined;
        try {
          if (!line)
            throw Error("Window sharing ended. Verify any previous action before retrying.");
          const data = JSON.parse(line);
          if (data.error) throw Error(data.error);
          resolve(data);
        } catch (error) {
          close(session);
          reject(error);
        }
      };
      if (action !== "start") session.child!.stdin.write(JSON.stringify(input) + "\n");
    });
  };
}
export const windowAssist = windowBroker();
