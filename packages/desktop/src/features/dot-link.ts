import { app, clipboard, safeStorage, shell } from "electron";
import { randomBytes, createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { readFile, rm, rename, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { z } from "zod";
import { getPaseoHome } from "../daemon/daemon-manager.js";
import { installClient, ready, credentials } from "./dot-runtime.js";

const dir = () =>
  join(
    app.getPath("userData"),
    "dot-link",
    createHash("sha256").update(getPaseoHome()).digest("hex"),
  );
const config = () => join(dir(), "connection.enc");
const request = z.discriminatedUnion("action", [
  z.object({
    action: z.enum(["status", "disconnect", "retry", "pair", "tunnels", "keys", "plugins"]),
  }),
  credentials.extend({ action: z.literal("connect") }),
]);
let runtime: { child: ChildProcess; stop: () => void; home: string; file: string } | undefined;
let closing = false;
let busy = false;
let failed = false;
function secure() {
  if (
    !safeStorage.isEncryptionAvailable() ||
    (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text")
  )
    throw Error("storage");
}
export function stopDot() {
  const prev = runtime;
  runtime = undefined;
  prev?.stop();
}
export function disposeDot() {
  closing = true;
  stopDot();
}
async function start(input: z.infer<typeof credentials>, save: boolean) {
  secure();
  const home = getPaseoHome();

  const { openDot } = await import("@getpaseo/server/dot-link");
  const bin = await installClient(dir());
  const tmp = dirname(bin);
  const file = join(tmp, "health");
  const release = () =>
    void rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  if (closing) {
    release();
    return;
  }
  const endpoint = await openDot(home).catch((err: unknown) => {
    release();
    throw err;
  });
  if (closing) {
    endpoint.close();
    release();
    return;
  }
  const env: NodeJS.ProcessEnv = { NEKO_DOT_KEY: input.key };
  for (const k of [
    "HOME",
    "PATH",
    "TMPDIR",
    "SystemRoot",
    "LOCALAPPDATA",
    "USERPROFILE",
    "TEMP",
    "TMP",
  ])
    if (process.env[k]) env[k] = process.env[k];
  let child: ChildProcess;
  try {
    child = spawn(
      bin,
      [
        "run",
        "--control-plane.tunnel-id",
        input.tunnel,
        "--control-plane.api-key",
        "env:NEKO_DOT_KEY",
        "--mcp.server-url",
        "url=" + endpoint.url,
        "--health.listen-addr",
        "127.0.0.1:0",
        "--health.url-file",
        file,
      ],
      { env, stdio: "ignore", windowsHide: true, cwd: tmp },
    );
  } catch (err) {
    endpoint.close();
    release();
    throw err;
  }
  runtime = {
    child,
    file,
    home,
    stop() {
      endpoint.close();
      child.kill();
    },
  };
  const ended = () => {
    endpoint.close();
    release();
    if (runtime?.child === child) {
      runtime = undefined;
      failed = true;
    }
  };
  child.once("error", ended);
  child.once("exit", ended);
  if (save) {
    const encrypted = safeStorage.encryptString(
      JSON.stringify({ home, ...credentials.parse(input) }),
    );
    const stage = join(dir(), randomBytes(12).toString("hex"));
    await writeFile(stage, encrypted, { mode: 0o600, flag: "wx" });
    try {
      await rename(stage, config());
    } finally {
      await rm(stage, { force: true });
    }
  }
}
async function saved() {
  const file = await readFile(config()).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return null;
  });
  if (!file) return null;
  secure();
  const data = JSON.parse(safeStorage.decryptString(file));
  if (data.home !== getPaseoHome()) throw Error("profile");
  return credentials.parse(data);
}
async function status() {
  if (busy) return "starting";
  if (!runtime) return failed ? "error" : "off";
  const r = runtime;
  if (r.home !== getPaseoHome()) {
    stopDot();
    failed = true;
    return "error";
  }
  if (!(await ready(r.file))) return "offline";
  const { dotRoute } = await import("@getpaseo/server/dot-link");
  return runtime === r && (await dotRoute(r.home)) ? "paired" : "online";
}
async function copyPair(home: string) {
  if (!runtime || home !== runtime.home || !(await ready(runtime.file))) return false;
  const pair = (await readFile(join(home, "external-agents-v1", "dot-pair"), "utf8")).trim();
  if (!/^[a-f0-9]{32}$/.test(pair)) throw Error("pair");
  clipboard.writeText(pair);
  return true;
}
export async function dotLink(raw: unknown) {
  const parsed = request.safeParse(raw);
  if (!parsed.success) return "error";
  const input = parsed.data;
  if (input.action === "status") return status().catch(() => "error");
  if (busy || closing) return "starting";
  busy = true;
  try {
    const home = getPaseoHome();
    if (input.action === "keys" || input.action === "tunnels" || input.action === "plugins") {
      await shell.openExternal(
        input.action === "plugins"
          ? "https://chatgpt.com/plugins"
          : "https://platform.openai.com/settings/organization/" +
              (input.action === "keys" ? "api-keys" : "tunnels"),
      );
    } else if (input.action === "pair") {
      if (!(await copyPair(home))) return "offline";
    } else if (input.action === "disconnect") {
      stopDot();
      const { clearDot } = await import("@getpaseo/server/dot-link");
      await rm(config(), { force: true });
      await clearDot(home);
      failed = false;
    } else {
      const data = input.action === "connect" ? input : await saved();
      if (!data) {
        failed = false;
        return "off";
      }
      {
        if (
          input.action === "connect" &&
          (await readFile(config()).then(
            () => true,
            () => false,
          ))
        )
          return "error";
        stopDot();
        failed = false;
        await start(data, input.action === "connect");
      }
    }
  } catch {
    failed = true;
    stopDot();
    return "error";
  } finally {
    busy = false;
  }
  return status().catch(() => "error");
}
