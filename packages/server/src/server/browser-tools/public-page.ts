import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { BlockList, isIPv6 } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isAgentBrowserId } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type { BrowserToolsBroker } from "./broker.js";
import { hostWorkload } from "../host-workload.js";

const sandbox =
  '(version 1)\n(deny default)\n(import "system.sb")\n(allow process-exec file-read* file-map-executable (literal (param "BIN")))\n(allow file-read* file-write* (subpath (param "TMP")))\n(allow file-read* (subpath "/private/etc") (subpath "/dev"))\n(allow sysctl-read network-outbound)\n(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.SystemConfiguration.DNSConfiguration") (global-name "com.apple.trustd.agent"))\n(allow process-info* (target self))';
const digest = "f38b86b84c97e679f20ef814eeb26198bfbd6451fe7a7fcadf4c3049395b012f";
const run = promisify(execFile);
let verified: string | undefined;
async function engine() {
  if (process.platform !== "darwin" || process.arch !== "arm64") return;
  const binary = join(
    homedir(),
    "Library/Application Support/Neko Agent/engines/obscura-0.2.9/obscura",
  );
  const st = await lstat(binary).catch(() => undefined);
  if (!st?.isFile() || st.uid !== process.getuid?.() || st.mode & 0o022) return;
  const key = [st.dev, st.ino, st.ctimeMs, st.size].join(":");
  if (verified !== key) {
    const hash = createHash("sha256");
    for await (const part of createReadStream(binary)) hash.update(part);
    if (hash.digest("hex") !== digest) return;
    verified = key;
  }
  return binary;
}
async function extract(url: string, signal: AbortSignal) {
  const binary = await engine();
  if (!binary) return;
  const dir = await mkdtemp(join(tmpdir(), "neko-obscura-"));
  try {
    const cwd = await realpath(dir);
    const { stdout } = await run(
      "/usr/bin/sandbox-exec",
      [
        "-D",
        "BIN=" + binary,
        "-D",
        "TMP=" + cwd,
        "-p",
        sandbox,
        binary,
        "fetch",
        "--dump",
        "text",
        "--quiet",
        "--timeout",
        "8",
        url,
      ],
      {
        cwd,
        env: { HOME: cwd, TMPDIR: cwd, PATH: "/usr/bin:/bin" },
        timeout: 10000,
        maxBuffer: 2 * 1024 * 1024,
        killSignal: "SIGKILL",
        signal,
      },
    );
    return stdout.trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const reserved = new BlockList();
for (const range of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
]) {
  const [ip, bits] = range.split("/");
  reserved.addSubnet(ip!, Number(bits));
}
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");
async function checkPublic(url: string) {
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$|\.$/g, "");
  if (
    !/^https?:$/.test(u.protocol) ||
    u.username ||
    u.password ||
    u.port ||
    (!host.includes(".") && !isIPv6(host)) ||
    /\.(local|localhost|internal|lan|home|arpa)$/i.test(host) ||
    [...u.searchParams.keys()].some((k) =>
      /token|signature|password|secret|credential|api.?key|^key$|^code$/i.test(k),
    )
  )
    throw new Error("Public pages only");
  const ips = await lookup(host, { all: true });
  if (
    !ips.length ||
    ips.some(({ address, family }) =>
      family === 6
        ? !global6.check(address, "ipv6") || reserved.check(address, "ipv6")
        : reserved.check(address),
    )
  )
    throw new Error("Public pages only");
}
interface Reader {
  agentId: string;
  workspaceId: string;
  cwd?: string;
  broker: Pick<BrowserToolsBroker, "execute">;
  signal?: AbortSignal;
}
export async function readPublicPage(
  url: string,
  { broker, signal, ...scope }: Reader,
  read = extract,
) {
  const deadline = AbortSignal.timeout(35000);
  const active = signal ? AbortSignal.any([deadline, signal]) : deadline;
  return hostWorkload.run("research", active, async () => {
    await checkPublic(url);
    active.throwIfAborted();
    const text = await read(url, active);
    active.throwIfAborted();
    if (text)
      return { engine: "obscura", text: text.slice(0, 12000), truncated: text.length > 12000 };
    // Never replay a rejected navigation. Only absent engines or empty pages reach this path.
    const base = { ...scope, agentBrowserIsolation: true as const };
    const tab = await broker.execute({
      ...base,
      timeoutMs: 12000,
      command: { command: "new_tab", args: { url } },
    });
    if (
      !tab.ok ||
      tab.result.command !== "new_tab" ||
      tab.result.shownBeside ||
      tab.result.workspaceId !== scope.workspaceId ||
      !isAgentBrowserId(tab.result.browserId)
    )
      throw new Error("No isolated tab");
    const browserId = tab.result.browserId;
    let page;
    let cleaned = false;
    try {
      active.throwIfAborted();
      const snap = await broker.execute({
        ...base,
        timeoutMs: 8000,
        command: { command: "snapshot", args: { browserId } },
      });
      active.throwIfAborted();
      if (
        !snap.ok ||
        snap.result.command !== "snapshot" ||
        snap.result.browserId !== browserId ||
        snap.result.shownBeside ||
        (snap.result.workspaceId && snap.result.workspaceId !== scope.workspaceId) ||
        !snap.result.snapshot.trim()
      )
        throw new Error("No isolated snapshot");
      page = {
        engine: "chromium",
        text: snap.result.snapshot.slice(0, 12000),
        truncated: snap.result.truncated || snap.result.snapshot.length > 12000,
      };
    } finally {
      const closed = await broker
        .execute({
          ...base,
          timeoutMs: 3000,
          command: { command: "close_tab", args: { browserId } },
        })
        .catch(() => undefined);
      cleaned =
        !!closed?.ok &&
        closed.result.command === "close_tab" &&
        closed.result.browserId === browserId;
    }
    if (!cleaned) throw new Error("Isolated tab cleanup failed");
    return page;
  });
}
