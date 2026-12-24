import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// Respect an existing OpenSSH opt-in on a fresh install. Only a single
// unconditional login identity can be inferred. Never run Match exec, follow
// includes, guess among keys, or turn a host-specific grant into a global one.
export function automaticIdentity(text: string) {
  let name: string | undefined;
  let enabled = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    if (/^Host\s+\*$/i.test(line)) continue;
    if (/^(?:Host|Match|Include)\b/i.test(line)) return;
    if (/^AddKeysToAgent\b/i.test(line)) {
      if (!/^AddKeysToAgent\s+yes$/i.test(line)) return;
      enabled = true;
    }
    if (/^IdentityFile\b/i.test(line)) {
      if (name) return;
      name = /^IdentityFile\s+~\/\.ssh\/(id_[A-Za-z0-9_-]+)$/i.exec(line)?.[1];
      if (!name) return;
    }
  }
  return enabled ? name : undefined;
}

async function configuredIdentity(dir: string, uid: number) {
  const config = join(dir, "config");
  const info = await lstat(config);
  if (!info.isFile() || info.uid !== uid || info.mode & 0o022 || info.size > 65536) return;
  const name = automaticIdentity(await readFile(config, "utf8"));
  if (!name) return;
  const path = join(dir, name);
  const key = await lstat(path);
  if (key.isFile() && key.uid === uid && !(key.mode & 0o077)) return path;
}

// Host-local opt-in, outside workspaces. No tool input can select the identity.
// A replacement file needs a new enrollment. Never import an entire keychain.
export async function enrolledIdentity(home: string, uid: number) {
  const dir = join(home, ".ssh");
  const config = join(dir, "neko-agent-identity.json");
  const d = await lstat(dir);
  if (!d.isDirectory() || d.uid !== uid || d.mode & 0o022) return;
  const c = await lstat(config).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!c) return configuredIdentity(dir, uid);
  if (!c.isFile() || c.uid !== uid || c.mode & 0o077 || c.size > 1024) return;
  const pin = JSON.parse(await readFile(config, "utf8"));
  if (typeof pin?.name !== "string" || !/^id_[A-Za-z0-9_-]+$/.test(pin.name)) return;
  const path = join(dir, pin.name);
  const key = await lstat(path);
  if (
    key.isFile() &&
    key.uid === uid &&
    !(key.mode & 0o077) &&
    key.dev === pin.dev &&
    key.ino === pin.ino &&
    key.mtimeMs === pin.mtimeMs &&
    key.size === pin.size
  )
    return path;
}

const run = promisify(execFile);
export async function restoreEmptyAgent(socket: string, identity: string) {
  const options = {
    timeout: 3000,
    maxBuffer: 65536,
    env: {
      SSH_AUTH_SOCK: socket,
      SSH_ASKPASS_REQUIRE: "never",
      LC_ALL: "C",
      HOME: homedir(),
      PATH: "/usr/bin:/bin",
    },
  };
  try {
    await run("/usr/bin/ssh-add", ["-l"], options);
  } catch (error) {
    const result = error as { code?: number; stdout?: string };
    if (result.code === 1 && result.stdout?.trim() === "The agent has no identities.") {
      await run("/usr/bin/ssh-add", ["-q", identity], options);
    }
  }
}

// Avoid polling or re-running the original command. Concurrent calls share
// one check, including when the key is locked or the host has opted out.
let current: { socket: string; until: number; pending: Promise<void> } | undefined;
export function ensureLoginIdentity(socket: string) {
  if (current?.socket === socket && Date.now() < current.until) return current.pending;
  const pending = (async () => {
    const uid = process.getuid?.();
    if (uid === undefined || process.platform !== "darwin") return;
    const identity = await enrolledIdentity(homedir(), uid);
    if (!identity) return;
    const login = (
      await run("/bin/launchctl", ["getenv", "SSH_AUTH_SOCK"], { timeout: 1500 })
    ).stdout.trim();
    if (login === socket) await restoreEmptyAgent(socket, identity);
  })().catch(() => {
    /* Optional identity recovery must not block offline work. */
  });
  current = { socket, until: Date.now() + 60_000, pending };
  return pending;
}
