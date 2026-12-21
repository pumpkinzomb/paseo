import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  MemoryResultsSchema,
  type MemoryLookup,
  type MemoryResults,
} from "@getpaseo/protocol/messages";
import type { ConnectedHosts } from "./index.js";
import { searchLocal, type LocalSearch } from "../agent/linked-memory.js";

// Fixed executable locations only. User text and session credentials never become argv.
const helper = `for app in "/Applications/Neko Agent.app" "/Applications/Paseo.app" "$HOME/Documents/Paseo/Neko Agent.app" "$HOME/Documents/Paseo/Paseo.app"; do if test -x "$app/Contents/Resources/bin/paseo"; then exec "$app/Contents/Resources/bin/paseo" permit delegation memory-stdin; fi; done; exec paseo permit delegation memory-stdin`;
type Route = Awaited<ReturnType<ConnectedHosts["trustedOwnerSshRoute"]>>;
interface Pending {
  resolve: (result: MemoryResults) => void;
  reject: (e: Error) => void;
}
class Reader {
  private child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private pending = new Map<string, Pending>();
  private expiry?: ReturnType<typeof setTimeout>;
  private closed = false;
  constructor(
    private route: Route,
    private drop: () => void,
  ) {
    const { target } = route;
    this.child = spawn(
      process.platform === "win32" ? "ssh.exe" : "/usr/bin/ssh",
      [
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "UpdateHostKeys=no",
        "-o",
        "ClearAllForwardings=yes",
        "-o",
        "ConnectTimeout=3",
        ...(target.sshPort ? ["-p", String(target.sshPort)] : []),
        "--",
        target.host,
        helper,
      ],
      { stdio: "pipe", windowsHide: true },
    );
    this.child.stderr.resume();
    this.child.once("error", this.close);
    this.child.once("close", this.close);
    this.child.stdin.on("error", this.close);
    this.child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buffer += chunk;
      if (this.buffer.length > 256000) return this.close();
      while (this.buffer.includes("\n")) {
        const at = this.buffer.indexOf("\n");
        const line = this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + 1);
        try {
          const { id, result } = JSON.parse(line);
          const pending = this.pending.get(id);
          if (!pending) continue;
          const value = MemoryResultsSchema.parse(result);
          this.pending.delete(id);
          pending.resolve(value);
        } catch {
          this.close();
          break;
        }
      }
    });
  }
  usable() {
    try {
      this.route.assertCurrent();
      return !this.closed;
    } catch {
      return false;
    }
  }
  close = () => {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.expiry);
    this.drop();
    this.child.kill();
    for (const call of this.pending.values()) call.reject(Error("Memory route ended"));
    this.pending.clear();
  };
  async read(serverId: string, search: MemoryLookup) {
    this.route.assertCurrent();
    if (this.pending.size >= 3 || this.closed) throw Error("Memory route busy");
    clearTimeout(this.expiry);
    this.expiry = setTimeout(this.close, 60000);
    this.expiry.unref();
    const id = randomUUID();
    const result = new Promise<MemoryResults>((resolve, reject) =>
      this.pending.set(id, { resolve, reject }),
    );
    this.child.stdin.write(JSON.stringify({ id, serverId, search }) + "\n");
    const timer = setTimeout(this.close, 6000);
    try {
      return await result;
    } finally {
      clearTimeout(timer);
    }
  }
}
const readers = new WeakMap<ConnectedHosts, Map<string, Reader>>();
export async function readPeer(
  hosts: ConnectedHosts,
  serverId: string,
  search: MemoryLookup,
  current: () => boolean,
) {
  const route = await hosts.trustedOwnerSshRoute(serverId, current);
  route.assertCurrent();
  const pool = readers.get(hosts) ?? new Map<string, Reader>();
  readers.set(hosts, pool);
  let reader = pool.get(serverId);
  if (reader && !reader.usable()) {
    reader.close();
    reader = undefined;
  }
  if (!reader) {
    reader = new Reader(route, () => pool.delete(serverId));
    pool.set(serverId, reader);
  }
  try {
    const result = await reader.read(serverId, search);
    route.assertCurrent();
    return result;
  } catch (err) {
    reader.close();
    throw err;
  }
}

export async function linkedSearch(
  ctx: LocalSearch,
  hosts: ConnectedHosts | undefined,
  search: MemoryLookup,
  peer = readPeer,
) {
  const results: MemoryResults = { hits: [], unavailable: [], more: false };
  if (!ctx.current() || !(await ctx.memory.read()).enabled) return results;
  const directory = await hosts?.list();
  const targets =
    directory?.hosts.filter((h) => h.enabled && h.serverId !== directory.self.serverId) ?? [];
  const budget = search.automatic ? 540 : 6200;
  async function query(label: string, work: Promise<MemoryResults>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const host = label.slice(0, 128);
    try {
      const result = await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error("Timeout")), budget);
        }),
      ]);
      results.more ||= result.more;
      for (const hit of result.hits.slice(0, 12)) results.hits.push({ ...hit, host });
    } catch {
      results.unavailable.push(host);
    } finally {
      clearTimeout(timer);
    }
  }
  const tasks = [query(directory?.self.label || "Local", searchLocal(ctx, search, false))];
  for (const h of targets) {
    const label = (h.label || h.serverId || h.registrationId).slice(0, 128);
    if (!hosts || h.status !== "online" || !h.serverId || tasks.length >= 16) {
      results.unavailable.push(label);
      continue;
    }
    tasks.push(query(label, peer(hosts, h.serverId, search, ctx.current)));
  }
  await Promise.all(tasks);
  if (!ctx.current() || !(await ctx.memory.read()).enabled)
    throw Error("Memory no longer available");
  results.hits.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));
  results.unavailable = results.unavailable.slice(0, 128);
  return results;
}
