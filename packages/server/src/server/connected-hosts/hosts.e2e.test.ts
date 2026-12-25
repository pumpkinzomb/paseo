import {
  agentSubscriptionsSchema,
  createSqliteAgentSubscriptionStore,
} from "../agent/agent-subscriptions/index.js";
import { openDaemonDatabase } from "../database/index.js";
function readSavedSubscriptions(home: string) {
  const dbPath = join(home, "paseo.db");
  if (!existsSync(dbPath)) return Promise.resolve([]);
  const db = openDaemonDatabase({
    path: dbPath,
    modules: [agentSubscriptionsSchema],
    logger: pino({ level: "silent" }),
  });
  return createSqliteAgentSubscriptionStore(db)
    .list()
    .finally(() => db.close());
}

import { ownerRequest } from "../test-utils/owner-request.js";
import { DatabaseSync } from "node:sqlite";
// A settled subscription retains its delivery cursor so a restart cannot replay it.
function pendingEdges(home: string) {
  const db = new DatabaseSync(join(home, "paseo.db"), { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT target_agent_id FROM agent_subscriptions WHERE last_notified_turn_id IS NULL",
      )
      .all();
  } finally {
    db.close();
  }
}
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import { openRoutedNetworkTunnel } from "../../../../client/src/hosts/routed-network-tunnel.js";

import { randomBytes } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { z } from "zod";
import pino from "pino";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, expect, test } from "vitest";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient, createHostChannelTransport } from "@getpaseo/client/node";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

import type { HostDirectory } from "@getpaseo/protocol/hosts";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import {
  decodeNetworkTunnelFrame,
  encodeNetworkTunnelFrame,
  type DecodedNetworkTunnelFrame,
  type NetworkTunnelFrame,
} from "@getpaseo/protocol/network-tunnel";

const cleanup: (() => Promise<unknown>)[] = [];

function mcpTransport(
  host: Pick<TestPaseoDaemon, "port" | "daemon" | "ownerEndpoint">,
  callerAgentId?: string,
): StreamableHTTPClientTransport {
  const url = new URL(`http://127.0.0.1:${host.port}/_internal/mcp/agents`);
  if (callerAgentId) url.searchParams.set("callerAgentId", callerAgentId);
  const token = callerAgentId
    ? host.daemon.agentManager.getAgentMcpToken(callerAgentId)
    : undefined;
  return new StreamableHTTPClientTransport(url, {
    requestInit: token
      ? { headers: { Authorization: `Bearer ${token}` } }
      : ownerRequest(host.ownerEndpoint!),
  });
}

// These asynchronous failures otherwise disappear into the fixture's silent logger.
// Only completion errors and filesystem metadata belong in CI, never prompts or credentials.
function completionLogger() {
  return pino(
    {
      level: "warn",
      serializers: {
        err: (error) => ({
          type: error.name,
          code: error.code,
          syscall: error.syscall,
          path: typeof error.path === "string" ? basename(error.path) : undefined,
          dest: typeof error.dest === "string" ? basename(error.dest) : undefined,
        }),
      },
    },
    {
      write(line) {
        const record = JSON.parse(line);
        if (
          record.context !== "Failed to dispatch queued agent message" &&
          ![
            "Agent message batch dispatch failed",
            "Retrying finish subscription",
            "Finish subscription failed",
          ].includes(record.msg)
        )
          return;
        console.error("Completion diagnostic", {
          time: record.time,
          message: record.msg,
          agentId: record.agentId,
          messageIds: record.messageIds,
          subscription: record.subscription,
          error: record.err,
        });
      },
    },
  );
}
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});
async function daemon(
  options: Parameters<typeof createTestPaseoDaemon>[0] = {},
): Promise<TestPaseoDaemon> {
  const instance = await createTestPaseoDaemon(options);
  cleanup.push(() => instance.close());
  return instance;
}
async function api(instance: TestPaseoDaemon) {
  const client = createHostClient(`127.0.0.1:${instance.port}`, {
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
  });
  await client.connect();
  expect(client.getLastServerInfoMessage()).toMatchObject({
    sourceId: "owner",
  });
  expect(client.getLastServerInfoMessage()).not.toHaveProperty("principalId");
  const paseo = createPaseoApi(client);
  cleanup.push(async () => {
    await paseo.dispose();
    await client.close();
  });
  return { paseo, client };
}
async function online(paseo: ReturnType<typeof createPaseoApi>): Promise<HostDirectory> {
  let directory!: HostDirectory;
  await expect
    .poll(
      async () => {
        directory = await paseo.hosts.list();
        return directory.hosts[0]?.status;
      },
      { timeout: 15000 },
    )
    .toBe("online");
  return directory;
}

test("SDK saves unreachable hosts, rejects syntax and preserves source identity without exposing secrets", async () => {
  const a = await daemon();
  const { paseo } = await api(a);
  await expect(paseo.hosts.add({ connection: "ssh://-bad" })).rejects.toMatchObject({
    code: "invalid_connection",
  });
  for (const connection of [
    "alice:example-secret@localhost:6767",
    "not-a-scheme://localhost:6767",
    "localhost/path:6767",
  ]) {
    const failure = await paseo.hosts.add({ connection }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "invalid_connection" });
    expect(String(failure)).not.toContain("example-secret");
    expect((await paseo.hosts.list()).hosts).toEqual([]);
  }
  const saved = await paseo.hosts.add({
    connection: "tcp://127.0.0.1:1?password=private-secret",
    label: "Unavailable",
    metadata: { team: "infra" },
    sourceKey: "stable",
  });
  expect(saved).toMatchObject({
    registrationId: expect.stringMatching(/^hst_/),
    serverId: null,
    label: "Unavailable",
    source: { id: "owner", key: "stable" },
    metadata: { team: "infra" },
    enabled: true,
  });
  expect(JSON.stringify(await paseo.hosts.list())).not.toContain("private-secret");
  await paseo.hosts.update(saved.registrationId, { enabled: false });
  expect(
    await paseo.hosts.add({
      connection: "tcp://127.0.0.1:1?password=private-secret",
      label: "Unavailable",
      metadata: { team: "infra" },
      sourceKey: "stable",
    }),
  ).toMatchObject({
    registrationId: saved.registrationId,
    enabled: false,
    status: "disabled",
  });
  await expect(
    paseo.hosts.add({ connection: "127.0.0.1:2", sourceKey: "stable" }),
  ).rejects.toMatchObject({ code: "source_conflict" });
  await paseo.hosts.remove(saved.registrationId);
  expect((await paseo.hosts.list()).hosts).toEqual([]);
});

test("app registrations pin the probed daemon and reuse an existing disabled host", async () => {
  const a = await daemon();
  const b = await daemon();
  const wire = await hostWire(b);
  const { paseo } = await api(a);
  const { self } = await paseo.hosts.list();

  await expect(
    paseo.hosts.add({
      connection: wire.connection,
      expectedServerId: self.serverId,
    }),
  ).rejects.toMatchObject({ code: "self_host" });
  const mismatched = await paseo.hosts.add({
    connection: wire.connection,
    expectedServerId: "srv_wrong_destination",
  });
  await expect
    .poll(
      async () =>
        (await paseo.hosts.list()).hosts.find(
          (host) => host.registrationId === mismatched.registrationId,
        ),
      { timeout: 10000 },
    )
    .toMatchObject({
      serverId: "srv_wrong_destination",
      status: "error",
      error: { code: "server_id_mismatch" },
    });
  await paseo.hosts.remove(mismatched.registrationId);

  const expectedServerId = (await (await api(b)).paseo.hosts.list()).self.serverId;
  const saved = await paseo.hosts.add({
    connection: wire.connection,
    expectedServerId,
  });
  await expect
    .poll(
      async () =>
        (await paseo.hosts.list()).hosts.find(
          (host) => host.registrationId === saved.registrationId,
        ),
      { timeout: 10000 },
    )
    .toMatchObject({ serverId: expectedServerId, status: "online" });
  await paseo.hosts.update(saved.registrationId, { enabled: false });
  await expect(
    paseo.hosts.add({ connection: wire.connection, expectedServerId }),
  ).resolves.toMatchObject({
    registrationId: saved.registrationId,
    enabled: false,
  });
  expect((await paseo.hosts.list()).hosts).toHaveLength(1);
});

test("ordinary routed APIs isolate scopes and enforce one-hop, disable and origin disposal", async () => {
  const b = await daemon();
  const wire = await hostWire(b);
  const a = await daemon();
  const { paseo } = await api(a);
  const observation = paseo.hosts.observe();
  expect((await observation.ready).hosts).toEqual([]);
  const saved = await paseo.hosts.add({
    connection: wire.connection,
    label: "B",
  });
  const directory = await online(paseo);
  const serverId = directory.hosts[0]!.serverId!;
  const first = await paseo.hosts.client(serverId);
  const second = await paseo.hosts.client(serverId);
  expect(wire.connections()).toBe(1);
  expect(wire.active()).toBe(1);
  const workspaces = await second.workspaces.list({ subscribe: {} });
  expect(workspaces.entries).toEqual([]);
  await first.dispose();
  expect(wire.active()).toBe(1);
  expect((await second.workspaces.list()).entries).toEqual([]);
  await expect(second.hosts.client(directory.self.serverId)).rejects.toMatchObject({
    code: "unsupported_capability",
  });
  await paseo.hosts.update(saved.registrationId, { enabled: false });
  await expect(paseo.hosts.client(serverId)).rejects.toMatchObject({
    code: "host_disabled",
  });
  await paseo.hosts.update(saved.registrationId, { enabled: true });
  await online(paseo);
  await expect
    .poll(
      async () => {
        try {
          return (await second.workspaces.list()).entries.length;
        } catch {
          return -1;
        }
      },
      { timeout: 20000 },
    )
    .toBe(0);
  expect(wire.connections()).toBe(2);
  expect(wire.active()).toBe(1);
  await second.dispose();
  expect(wire.active()).toBe(1);
  await observation.release();
  await paseo.dispose();
});

test("routed authority isolates simultaneous sessions and preserves ordinary permission RPC errors", async () => {
  const b = await daemon();
  const a = await daemon();
  const owner = await api(a);
  await owner.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const directory = await online(owner.paseo);
  const serverId = directory.hosts[0]!.serverId!;
  const viewerClient = createHostClient(`127.0.0.1:${a.port}`, {
    clientId: "overlapping",
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  await viewerClient.connect();
  const viewer = createPaseoApi(viewerClient);
  cleanup.push(async () => {
    await viewer.dispose();
    await viewerClient.close();
  });
  const remote = await viewer.hosts.client(serverId);
  expect((await remote.workspaces.list()).entries).toEqual([]);
  await expect(
    remote.workspaces.create({
      source: { kind: "directory", path: b.paseoHome },
    }),
  ).rejects.toMatchObject({ code: "access_denied" });
  await expect(viewer.hosts.add({ connection: "127.0.0.1:1" })).rejects.toMatchObject({
    code: "permission_denied",
  });
  expect((await owner.paseo.hosts.list()).hosts).toHaveLength(1);
  const directClient = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: crypto.randomUUID(),
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  await directClient.connect();
  const direct = createPaseoApi(directClient);
  cleanup.push(async () => {
    await direct.dispose();
    await directClient.close();
  });
  const input = { source: { kind: "directory" as const, path: b.workDir } };
  const directError = (await direct.workspaces.create(input).catch((error: unknown) => error)) as {
    code: string;
  };
  const remoteError = (await remote.workspaces.create(input).catch((error: unknown) => error)) as {
    code: string;
  };
  expect(directError.code).toBe("access_denied");
  expect(remoteError.code).toBe(directError.code);
  await remote.dispose();
});

test("distinct origin sessions cannot collide through a caller-selected route scope, including terminal binary output", async () => {
  const b = await daemon();
  const wire = await hostWire(b);
  const a = await daemon();
  const admin = await api(a);
  await admin.paseo.hosts.add({ connection: wire.connection });
  const serverId = (await online(admin.paseo)).hosts[0]!.serverId!;
  const remote = await admin.paseo.hosts.client(serverId);
  const workspace = await remote.workspaces.create({
    source: { kind: "directory", path: b.workDir },
  });
  const one = await workspace.terminals.create({
    command: process.execPath,
    args: ["-e", "process.stdin.on('data', data => process.stdout.write(data))"],
    name: "First",
  });
  const two = await workspace.terminals.create({
    command: process.execPath,
    args: ["-e", "process.stdin.on('data', data => process.stdout.write(data))"],
    name: "Second",
  });
  const firstOrigin = await api(a);
  const secondOrigin = await api(a);
  const first = await RoutePeer.open(firstOrigin.client, serverId);
  const second = await RoutePeer.open(secondOrigin.client, serverId);
  await first.subscribeTerminal(one.id);
  await second.subscribeTerminal(two.id);
  expect(wire.connections()).toBe(1);
  first.input("FIRST_ONLY\n");
  second.input("SECOND_ONLY\n");
  await expect.poll(() => first.output(), { timeout: 10000 }).toContain("FIRST_ONLY");
  await expect.poll(() => second.output(), { timeout: 10000 }).toContain("SECOND_ONLY");
  expect(first.output()).not.toContain("SECOND_ONLY");
  expect(second.output()).not.toContain("FIRST_ONLY");
  const firstBytes = new Uint8Array([0, 255, 128, 173]);
  const secondBytes = new Uint8Array([173, 128, 255, 0]);
  const paths = await Promise.all([
    first.upload("first.bin", firstBytes),
    second.upload("second.bin", secondBytes),
  ]);
  expect((await readFile(paths[0]!)).equals(firstBytes)).toBe(true);
  expect((await readFile(paths[1]!)).equals(secondBytes)).toBe(true);

  const unwrapped = wire.frames.map((frame) => {
    if (
      frame.binary &&
      frame.bytes.length > 4 &&
      frame.bytes[0] === 0x31 &&
      (frame.bytes[3]! & 0x07) === 0x07
    ) {
      return {
        binary: frame.bytes[2] === 1,
        bytes: inflateRawSync(frame.bytes.subarray(4)),
      };
    }
    return frame;
  });
  const binary = unwrapped.filter((frame) => frame.binary);
  expect(binary.length).toBeGreaterThan(0);
  expect(binary.every((frame) => decodeHostRouteFrame(frame.bytes) !== null)).toBe(true);
  expect(
    binary.some((frame) => {
      const payload = decodeHostRouteFrame(frame.bytes)!.payload;
      return Buffer.from(payload).equals(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.Input,
          slot: 0,
          payload: "FIRST_ONLY\n",
        }),
      );
    }),
  ).toBe(true);
  const json = unwrapped
    .filter((frame) => !frame.binary)
    .map((frame) => JSON.parse(frame.bytes.toString()));
  expect(json.filter((frame) => frame.type === "hello")).toHaveLength(1);
  expect(json.some((frame) => frame.message?.type === "hosts.link.open.request")).toBe(true);
  expect(
    json.some((frame) => frame.message?.binary === true || frame.message?.payload?.binary === true),
  ).toBe(false);
  await first.close();
  second.input("STILL_SECOND\n");
  await expect.poll(() => second.output(), { timeout: 10000 }).toContain("STILL_SECOND");
  await second.close();
  await one.kill();
  await two.kill();
  await remote.dispose();
});

import {
  encodeFileTransferFrame,
  FileTransferOpcode,
  decodeHostRouteFrame,
  decodeTerminalStreamFrame,
  encodeTerminalStreamFrame,
  TerminalStreamOpcode,
} from "@getpaseo/protocol/binary-frames/index";
import {
  WSOutboundMessageSchema,
  type SessionOutboundMessage,
  type SessionInboundMessage,
} from "@getpaseo/protocol/messages";
import { DaemonClient } from "../test-utils/daemon-client.js";
class RoutePeer {
  readonly messages: SessionOutboundMessage[] = [];
  readonly bytes: Uint8Array[] = [];
  private slot = -1;
  private detach = () => {};
  private constructor(
    private readonly origin: DaemonClient,
    private readonly routeId: string,
  ) {
    const binary = origin.subscribeHostFrames((frame) => {
      if (frame.routeId === routeId) this.bytes.push(frame.payload);
    });
    const text = origin.subscribeRawMessages((message) => {
      if (message.type !== "hosts.route.frame" || message.payload.subscriptionId !== routeId)
        return;
      {
        const frame = WSOutboundMessageSchema.parse(JSON.parse(message.payload.data));
        if (frame.type === "session") this.messages.push(frame.message);
      }
    });
    this.detach = () => {
      binary();
      text();
    };
  }
  static async open(origin: DaemonClient, serverId: string) {
    const peer = new RoutePeer(
      origin,
      await origin.openHostRoute(serverId, "same-untrusted-scope"),
    );
    origin.sendHostFrame(
      peer.routeId,
      JSON.stringify({
        type: "hello",
        clientId: "same-untrusted-client",
        clientType: "cli",
        protocolVersion: 1,
        capabilities: { owned_subscriptions: true },
      }),
    );
    await expect
      .poll(
        () =>
          peer.messages.filter(
            (message) => message.type === "status" && message.payload.status === "server_info",
          ).length,
        { timeout: 10000 },
      )
      .toBe(1);
    const info = peer.messages.find(
      (message) => message.type === "status" && message.payload.status === "server_info",
    );
    if (info?.type !== "status") throw new Error("Missing routed server info");
    expect(info.payload).toMatchObject({
      sourceId: `route:owner:${origin.getLastServerInfoMessage()!.serverId}:owner`,
    });
    expect(info.payload).not.toHaveProperty("principalId");
    return peer;
  }
  send(message: SessionInboundMessage) {
    this.origin.sendHostFrame(this.routeId, JSON.stringify({ type: "session", message }));
  }
  async subscribeTerminal(terminalId: string) {
    this.send({
      type: "subscribe_terminal_request",
      terminalId,
      requestId: "same-request",
    });
    await expect
      .poll(
        () =>
          this.messages.filter((message) => message.type === "subscribe_terminal_response").length,
        { timeout: 10000 },
      )
      .toBe(1);
    const response = this.messages.find(
      (message) => message.type === "subscribe_terminal_response",
    );
    if (response?.type !== "subscribe_terminal_response" || response.payload.slot === null)
      throw new Error("Missing terminal response");
    this.slot = response.payload.slot!;
  }
  input(text: string) {
    this.origin.sendHostFrame(
      this.routeId,
      encodeTerminalStreamFrame({
        opcode: TerminalStreamOpcode.Input,
        slot: this.slot,
        payload: text,
      }),
    );
  }
  async upload(fileName: string, bytes: Uint8Array) {
    const requestId = "same-upload-request";
    const modifiedAt = new Date().toISOString();
    this.send({
      type: "file.upload.request",
      requestId,
      fileName,
      mimeType: "application/octet-stream",
      size: bytes.length,
      modifiedAt,
    });
    for (const frame of [
      encodeFileTransferFrame({
        opcode: FileTransferOpcode.FileBegin,
        requestId,
        metadata: {
          mime: "application/octet-stream",
          size: bytes.length,
          encoding: "binary",
          modifiedAt,
          fileName,
        },
      }),
      encodeFileTransferFrame({
        opcode: FileTransferOpcode.FileChunk,
        requestId,
        payload: bytes,
      }),
      encodeFileTransferFrame({
        opcode: FileTransferOpcode.FileEnd,
        requestId,
      }),
    ])
      this.origin.sendHostFrame(this.routeId, frame);
    await expect
      .poll(() => this.messages.some((message) => message.type === "file.upload.response"), {
        timeout: 10000,
      })
      .toBe(true);
    const response = this.messages.find((message) => message.type === "file.upload.response");
    if (response?.type !== "file.upload.response" || !response.payload.file)
      throw new Error("Upload failed");
    return response.payload.file.path;
  }
  output() {
    return this.bytes
      .flatMap((bytes) => {
        const frame = decodeTerminalStreamFrame(bytes);
        return frame?.opcode === TerminalStreamOpcode.Output
          ? [new TextDecoder().decode(frame.payload)]
          : [];
      })
      .join("");
  }
  async close() {
    this.detach();
    this.origin.closeHostRoute(this.routeId);
  }
}

import { mkdir, writeFile, readFile, chmod, stat, readdir } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { userInfo } from "node:os";
import { resolveDaemonVersion } from "../daemon-version.js";

test("identity discovery failures remain inspectable and changing a pinned destination requires explicit replacement", async () => {
  const a = await daemon();
  const b = await daemon();
  const c = await daemon();
  const { paseo } = await api(a);
  const self = await paseo.hosts.add({ connection: `127.0.0.1:${a.port}` });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.error?.code, {
      timeout: 10000,
    })
    .toBe("self_host");
  expect((await paseo.hosts.list()).hosts[0]!.serverId).toBe(a.daemon.getServerId());
  await paseo.hosts.remove(self.registrationId);
  const original = await paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const bId = (await online(paseo)).hosts[0]!.serverId;
  const duplicate = await paseo.hosts.add({
    connection: `ws://127.0.0.1:${b.port}/ws`,
  });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[1]!.error?.code, {
      timeout: 10000,
    })
    .toBe("duplicate_host");
  expect((await paseo.hosts.list()).hosts[1]!.serverId).toBe(bId);
  await paseo.hosts.remove(duplicate.registrationId);
  await paseo.hosts.update(original.registrationId, {
    connection: `127.0.0.1:${c.port}`,
  });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.error?.code, {
      timeout: 10000,
    })
    .toBe("server_id_mismatch");
  expect((await paseo.hosts.list()).hosts[0]!.serverId).toBe(bId);
  await paseo.hosts.update(original.registrationId, {
    connection: `127.0.0.1:${c.port}`,
    replaceIdentity: true,
  });
  expect((await online(paseo)).hosts[0]!.serverId).toBe(c.daemon.getServerId());
});

test("disabled host configuration and source survive a fresh daemon instance", async () => {
  const root = await createTempDir("paseo-host-restart-");
  cleanup.push(() => removeTempDir(root));
  const a = await createTestPaseoDaemon({
    paseoHomeRoot: root,
    cleanup: false,
  });
  cleanup.push(() => a.close());
  const { paseo } = await api(a);
  const host = await paseo.hosts.add({
    connection: "tcp://127.0.0.1:1?password=secret",
    label: "Persistent",
    metadata: { team: "infra" },
    sourceKey: "stable",
  });
  await paseo.hosts.update(host.registrationId, { enabled: false });
  // Windows exposes inherited ACLs, not POSIX owner/group/other mode bits.
  if (process.platform !== "win32")
    expect((await stat(join(a.paseoHome, "hosts.json"))).mode & 0o777).toBe(0o600);
  await a.close();
  const restarted = await createTestPaseoDaemon({
    paseoHomeRoot: root,
    cleanup: false,
  });
  cleanup.push(() => restarted.close());
  const next = await api(restarted);
  expect((await next.paseo.hosts.list()).hosts).toEqual([
    expect.objectContaining({
      registrationId: host.registrationId,
      label: "Persistent",
      metadata: { team: "infra" },
      source: { id: "owner", key: "stable" },
      enabled: false,
      status: "disabled",
    }),
  ]);
});

test("server plugins use ordinary remote SDK operations and retain qualified source ownership on B", async () => {
  const b = await daemon();
  const a = await daemon();
  const { paseo, client } = await api(a);
  await paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(paseo)).hosts[0]!.serverId!;
  const directory = join(a.workDir, "host-plugin");
  await mkdir(directory);
  await writeFile(
    join(directory, "paseo-plugin.json"),
    JSON.stringify({
      id: "connected-host-test",
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    join(directory, "index.server.ts"),
    `
import { defineRpc } from "@getpaseo/plugin";
import { randomBytes } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { z } from "zod";
const operate = defineRpc({ name: "operate", input: z.object({ serverId: z.string(), path: z.string() }), output: z.object({ workspaceId: z.string(), registrationId: z.string(), sourceId: z.string() }) });
export default function contribute(server) {
  server.handle(operate, async (input, context) => {
    const remote = await context.paseo.hosts.client(input.serverId);
    try {
      const workspace = await remote.workspaces.create({ source: { kind: "directory", path: input.path }, title: "Plugin remote workspace" });
      const host = await remote.hosts.add({ connection: "127.0.0.1:1", sourceKey: "plugin-stable", metadata: { team: "plugin" } });
      return { workspaceId: workspace.id, registrationId: host.registrationId, sourceId: host.source.id };
    } finally { await remote.dispose(); }
  });
  return () => {};
}`,
  );
  await client.patchDaemonConfig({ pluginsEnabled: true });
  await client.installDirectoryPlugin(directory);
  const result = await client.invokePluginRpc("connected-host-test", "operate", {
    serverId,
    path: b.workDir,
  });
  expect(result).toEqual({
    workspaceId: expect.stringMatching(/^wks_/),
    registrationId: expect.stringMatching(/^hst_/),
    sourceId: `route:owner:${a.daemon.getServerId()}:plugin%3Aconnected-host-test`,
  });
  const direct = await api(b);
  expect((await direct.paseo.workspaces.list()).entries).toHaveLength(1);
  expect((await direct.paseo.hosts.list()).hosts[0]).toMatchObject({
    source: {
      id: `route:owner:${a.daemon.getServerId()}:plugin%3Aconnected-host-test`,
      key: "plugin-stable",
    },
    metadata: { team: "plugin" },
  });
  await client.removePlugin("connected-host-test");
  expect((await direct.paseo.workspaces.list()).entries).toHaveLength(1);
});

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

test("CLI host commands manage the selected daemon and emit secret-free structured output", async () => {
  const a = await daemon();
  const cli = async (...args: string[]) =>
    JSON.parse(
      (
        await promisify(execFile)(
          process.execPath,
          [
            "--conditions=source",
            "--import",
            "tsx",
            fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
            "--host",
            `127.0.0.1:${a.port}`,
            "host",
            ...args,
            "--json",
          ],
          { timeout: 20000 },
        )
      ).stdout,
    );
  const malformed = await cli("add", "alice:example-secret@localhost:6767").catch(
    (error: unknown) => error,
  );
  expect(malformed).toHaveProperty("stderr");
  expect((malformed as { stderr: string }).stderr).toContain("invalid_connection");
  expect((malformed as { stderr: string }).stderr).not.toContain("example-secret");
  expect(await cli("ls")).toEqual([]);
  const saved = await cli(
    "add",
    "tcp://127.0.0.1:1?password=cli-secret",
    "--label",
    "CLI host",
    "--meta",
    "team=infra",
  );
  expect(saved).toMatchObject({
    label: "CLI host",
    metadata: { team: "infra" },
    registrationId: expect.stringMatching(/^hst_/),
  });
  expect(JSON.stringify(await cli("ls"))).not.toContain("cli-secret");
  expect(
    await cli(
      "update",
      saved.registrationId,
      "--meta",
      "team=tools",
      "--meta",
      "other=value",
      "--remove-meta",
      "team",
    ),
  ).toMatchObject({ metadata: { other: "value" } });
  expect(await cli("disable", saved.registrationId)).toMatchObject({
    status: "disabled",
    enabled: false,
  });
  expect(await cli("inspect", saved.registrationId)).toMatchObject({
    enabled: false,
    targetDescription: "tcp://127.0.0.1:1",
  });
  expect(await cli("enable", saved.registrationId)).toMatchObject({
    enabled: true,
  });
  await cli("rm", saved.registrationId);
  expect(await cli("ls")).toEqual([]);
}, 60000);

test("resuming an A session with narrower grants terminates existing routes and restores observations with current authority", async () => {
  const b = await daemon();
  const a = await daemon();
  const admin = await api(a);
  await admin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(admin.paseo)).hosts[0]!.serverId!;
  const origin = createHostClient(`127.0.0.1:${a.port}`, {
    clientId: "resumed-authority",
    reconnect: { enabled: false },
  });
  await origin.connect();
  const paseo = createPaseoApi(origin);
  cleanup.push(async () => {
    await paseo.dispose();
    await origin.close();
  });
  const remote = await paseo.hosts.client(serverId);
  const observed = await remote.workspaces.list({ subscribe: {} });
  const snapshots: unknown[] = [];
  observed.subscription.subscribe({
    snapshot: (snapshot) => snapshots.push(snapshot),
    update() {},
  });
  const restricted = createHostClient(`127.0.0.1:${a.port}`, {
    clientId: "resumed-authority",
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  await restricted.connect();
  cleanup.push(() => restricted.close());
  await expect.poll(() => snapshots.length, { timeout: 15000 }).toBe(2);
  await expect(
    remote.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    }),
  ).rejects.toMatchObject({ code: "access_denied" });
  expect((await remote.workspaces.list()).entries).toEqual([]);
  await remote.dispose();
});

import { WebSocketServer, WebSocket } from "ws";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { once } from "node:events";
import { hashSync } from "bcryptjs";

test("old capabilities fail before execution and authentication errors recover through credential replacement", async () => {
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  const operations: string[] = [];
  ws.on("connection", (socket) =>
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "hello")
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv_old",
                hostname: "old",
                version: "0.1.0",
              },
            },
          }),
        );
      else if (frame.type === "session") operations.push(frame.message.type);
    }),
  );
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing old daemon port");
  const old = createHostClient(`127.0.0.1:${address.port}`, {
    clientId: "old-capability",
    reconnect: { enabled: false },
  });
  await old.connect();
  cleanup.push(() => old.close());
  await expect(createPaseoApi(old).hosts.add({ connection: "127.0.0.1:1" })).rejects.toMatchObject({
    code: "unsupported_capability",
  });
  expect(operations).toEqual([]);
  const a = await daemon();
  const { paseo } = await api(a);
  const registration = await paseo.hosts.add({
    connection: `127.0.0.1:${address.port}`,
  });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.error?.code, {
      timeout: 10000,
    })
    .toBe("unsupported_capability");
  await expect(paseo.hosts.client("srv_old")).rejects.toMatchObject({
    code: "unsupported_capability",
  });
  expect(operations).toEqual([]);
  await paseo.hosts.remove(registration.registrationId);
  const b = await createTestPaseoDaemon({
    auth: { password: hashSync("right-password", 4) },
  });
  cleanup.push(() => b.close());
  const saved = await paseo.hosts.add({
    connection: `tcp://127.0.0.1:${b.port}?password=wrong-password`,
  });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.error?.code, {
      timeout: 10000,
    })
    .toBe("authentication_failed");
  expect(JSON.stringify(await paseo.hosts.list())).not.toContain("wrong-password");
  await paseo.hosts.update(saved.registrationId, {
    connection: `tcp://127.0.0.1:${b.port}?password=right-password`,
  });
  expect((await online(paseo)).hosts[0]!.serverId).toBe(b.daemon.getServerId());
});

async function updatableDestination() {
  let features: { connectedHosts: boolean; hostMultiplexing: boolean } | undefined;
  let holding = false;
  const held: (() => void)[] = [];
  let connections = 0;
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  ws.on("connection", (socket) => {
    connections++;
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
      if (frame.type !== "hello") return;
      const reply = () =>
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv_updated",
                hostname: "updated",
                version: "0.12.0",
                ...(features ? { features } : {}),
              },
            },
          }),
        );
      if (holding) held.push(reply);
      else reply();
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing destination port");
  return {
    port: address.port,
    connections: () => connections,
    hold: () => {
      holding = true;
    },
    update: () => {
      features = { connectedHosts: true, hostMultiplexing: true };
      holding = false;
      for (const reply of held.splice(0)) reply();
    },
  };
}
async function capabilityRetry(paseo: ReturnType<typeof createPaseoApi>): Promise<number> {
  let retryAt = "";
  await expect
    .poll(
      async () => {
        const row = (await paseo.hosts.list()).hosts[0];
        retryAt = row?.nextRetryAt ?? "";
        return row;
      },
      { timeout: 5000 },
    )
    .toMatchObject({
      status: "offline",
      nextRetryAt: expect.any(String),
      error: { code: "unsupported_capability" },
    });
  return Date.parse(retryAt);
}

test("a destination updated past unsupported_capability keeps its guidance while retrying and comes online, while duplicate_host stays terminal", async () => {
  const destination = await updatableDestination();
  const a = await daemon();
  const { paseo } = await api(a);
  const host = await paseo.hosts.add({
    connection: `127.0.0.1:${destination.port}`,
  });
  await capabilityRetry(paseo);
  destination.hold();
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0], { timeout: 5000 })
    .toMatchObject({
      status: "connecting",
      error: { code: "unsupported_capability" },
    });
  await expect(paseo.hosts.client("srv_updated")).rejects.toMatchObject({
    code: "unsupported_capability",
  });
  destination.update();
  expect((await online(paseo)).hosts[0]).toMatchObject({
    registrationId: host.registrationId,
    serverId: "srv_updated",
    nextRetryAt: null,
    error: null,
  });
  await paseo.hosts.add({
    connection: `ws://127.0.0.1:${destination.port}/ws`,
  });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[1], { timeout: 5000 })
    .toMatchObject({
      status: "error",
      nextRetryAt: null,
      error: { code: "duplicate_host" },
    });
});

test("disabling or removing a host cancels its pending capability retry", async () => {
  const destination = await updatableDestination();
  const a = await daemon();
  const { paseo } = await api(a);
  const host = await paseo.hosts.add({
    connection: `127.0.0.1:${destination.port}`,
  });
  let retryAt = await capabilityRetry(paseo);
  let connections = destination.connections();
  await paseo.hosts.update(host.registrationId, { enabled: false });
  await new Promise((resolve) => setTimeout(resolve, retryAt - Date.now() + 500));
  expect(destination.connections()).toBe(connections);
  await paseo.hosts.update(host.registrationId, { enabled: true });
  retryAt = await capabilityRetry(paseo);
  connections = destination.connections();
  await paseo.hosts.remove(host.registrationId);
  await new Promise((resolve) => setTimeout(resolve, retryAt - Date.now() + 500));
  expect(destination.connections()).toBe(connections);
});

import {
  createDaemonChannel,
  exportPublicKey,
  generateKeyPair,
  openDaemonSecureChannel,
  type Transport,
} from "@getpaseo/relay/e2ee";
test("a capability retry over a relay keeps the protected endpoint security it negotiated", async () => {
  const keys = generateKeyPair();
  const legacyReceived: unknown[] = [];
  let connections = 0;
  let retryClosed = false;
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  ws.on("connection", (socket) => {
    connections++;
    const wire: Transport = {
      send: (data) => socket.send(data),
      close: (code, reason) => socket.close(code, reason),
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    socket.on("message", (data, isBinary) => {
      const bytes = Buffer.from(data as Buffer);
      wire.onmessage?.({
        data: isBinary
          ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
          : bytes.toString(),
        isBinary,
      });
    });
    socket.on("close", (code, reason) => wire.onclose?.(code, reason.toString()));
    if (connections > 1) {
      socket.on("close", () => {
        retryClosed = true;
      });
      void createDaemonChannel(wire, keys, {
        onmessage: (data) => legacyReceived.push(data),
      }).catch(() => {});
      return;
    }
    const channel = openDaemonSecureChannel(wire, {
      daemonKeyPair: keys,
      events: {
        onmessage: (data) => {
          if (typeof data !== "string" || JSON.parse(data).type !== "hello") return;
          void channel.then((secure) =>
            secure.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "status",
                  payload: {
                    status: "server_info",
                    serverId: "srv_relayed",
                    hostname: "relayed",
                    version: "0.12.0",
                  },
                },
              }),
            ),
          );
        },
      },
    });
    void channel.catch(() => {});
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing relay port");
  const a = await daemon();
  const { paseo } = await api(a);
  await paseo.hosts.add({
    connection: `relay://127.0.0.1:${address.port}/srv_relayed?key=${encodeURIComponent(exportPublicKey(keys.publicKey))}`,
  });
  await capabilityRetry(paseo);
  await expect.poll(() => retryClosed, { timeout: 15000 }).toBe(true);
  expect(legacyReceived).toEqual([]);
});

test("an unreachable saved target becomes online after its daemon starts without being added again", async () => {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("Missing reserved port");
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const a = await daemon();
  const { paseo } = await api(a);
  const host = await paseo.hosts.add({
    connection: `127.0.0.1:${address.port}`,
  });
  await expect
    .poll(async () => (await paseo.hosts.list()).hosts[0]!.status, {
      timeout: 10000,
    })
    .toBe("offline");
  const b = await createTestPaseoDaemon({ listenPort: address.port });
  cleanup.push(() => b.close());
  expect((await online(paseo)).hosts[0]).toMatchObject({
    registrationId: host.registrationId,
    serverId: b.daemon.getServerId(),
    status: "online",
    nextRetryAt: null,
    error: null,
  });
});

test("losing a sent mutation result retains ordinary errors, identifies the destination and never replays it", async () => {
  const b = await daemon();
  const a = await daemon();
  const { paseo, client } = await api(a);
  await paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(paseo)).hosts[0]!.serverId!;
  const remote = await paseo.hosts.client(serverId);
  const pending = remote.config.patch({ pluginsEnabled: false });
  const result = pending.catch((error: unknown) => error);
  await client.close();
  expect(await result).toMatchObject({
    code: "DAEMON_CONNECTION_LOST",
    outcome: "unknown",
    serverId,
  });
  await expect(remote.workspaces.list()).rejects.toMatchObject({
    code: "DAEMON_CONNECTION_LOST",
    serverId,
  });
  const direct = await api(b);
  await direct.client.close();
  const terminalFailure = (await direct.paseo.terminals
    .list()
    .catch((error: unknown) => error)) as Error;
  await expect(remote.terminals.list()).rejects.toThrow(terminalFailure.message);
  const creation = {
    source: { kind: "directory" as const, path: "/tmp" },
    workspaceId: "offline-never-created",
  };
  const creationFailure = (await direct.paseo.workspaces
    .create(creation)
    .catch((error: unknown) => error)) as Error;
  await expect(remote.workspaces.create(creation)).rejects.toThrow(creationFailure.message);
  await remote.dispose();
});

test("disposing an origin during routed handshake settles acquisition and closes only its pending session", async () => {
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  let connections = 0;
  let routeHello = false;
  let routeClosed = false;
  ws.on("connection", (socket) => {
    connections++;
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
      if (frame.type === "hello")
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv_pending",
                hostname: "pending",
                version: "0.12.0",
                features: {
                  connectedHosts: true,
                  hostMultiplexing: true,
                  ownedSubscriptions: true,
                },
              },
            },
          }),
        );
      if (frame.message?.type === "hosts.link.open.request")
        socket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "hosts.link.open.response",
              payload: {
                requestId: frame.message.requestId,
                routeId: "pending-channel",
              },
            },
          }),
        );
      if (frame.message?.type === "hosts.route.frame.request") routeHello = true;
      if (frame.message?.type === "hosts.route.close.request") routeClosed = true;
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>((resolve) => ws.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing pending endpoint port");
  const a = await daemon();
  const { paseo } = await api(a);
  await paseo.hosts.add({ connection: `127.0.0.1:${address.port}` });
  await online(paseo);
  const pending = paseo.hosts.client("srv_pending");
  const result = pending.catch((error: unknown) => error);
  await expect.poll(() => routeHello, { timeout: 10000 }).toBe(true);
  await paseo.dispose();
  expect(await result).toBeInstanceOf(Error);
  await expect.poll(() => routeClosed, { timeout: 10000 }).toBe(true);
  expect(ws.clients.size).toBe(1);
  expect(connections).toBe(1);
  routeClosed = false;
  const next = await api(a);
  await expect(next.paseo.hosts.client("srv_pending")).rejects.toMatchObject({
    code: "host_offline",
    serverId: "srv_pending",
  });
  await expect.poll(() => routeClosed, { timeout: 10000 }).toBe(true);
  expect(ws.clients.size).toBe(1);
  expect(connections).toBe(1);
  expect((await next.paseo.workspaces.list()).entries).toEqual([]);
  expect((await next.paseo.hosts.list()).hosts[0]?.status).toBe("online");
});

test("source-key registration remains idempotent at directory capacity", async () => {
  const { ConnectedHosts } = await import("./index.js");
  const home = await createTempDir("hosts-capacity-");
  cleanup.push(() => removeTempDir(home));
  const rows = Array.from({ length: 128 }, (_, index) => ({
    registrationId: `saved-${index}`,
    serverId: null,
    label: null,
    source: { id: "plugin:capacity", key: `key-${index}` },
    metadata: {},
    enabled: false,
    status: "disabled",
    targetDescription: "127.0.0.1:1",
    lastOnlineAt: null,
    nextRetryAt: null,
    error: null,
    connection: "127.0.0.1:1",
  }));
  await writeFile(join(home, "hosts.json"), JSON.stringify(rows));
  const registry = new ConnectedHosts({
    home,
    self: { serverId: "self", label: "self" },
  });
  cleanup.push(() => registry.close());
  const actor = { sourceId: "plugin:capacity", manageSources: false };
  await expect(
    registry.add({ connection: "127.0.0.1:1", sourceKey: "key-0" }, actor),
  ).resolves.toMatchObject({ registrationId: "saved-0", enabled: false });
  await expect(
    registry.add({ connection: "127.0.0.1:1", sourceKey: "new" }, actor),
  ).rejects.toMatchObject({ code: "resource_limit" });
});

/** Real WebSocket proxy records the A–B physical wire without replacing either daemon. */
async function hostWire(b: TestPaseoDaemon, options: { legacyFlowControl?: boolean } = {}) {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  const frames: {
    binary: boolean;
    bytes: Buffer;
    direction: "toB" | "fromB";
  }[] = [];
  let connections = 0;
  wss.on("connection", (downstream) => {
    connections++;
    const upstream = new WebSocket(`ws://127.0.0.1:${b.port}/ws`);
    const pending: (() => void)[] = [];
    upstream.on("open", () => {
      for (const send of pending.splice(0)) send();
    });
    downstream.on("message", (data, binary) => {
      let bytes = Buffer.from(data as Buffer);
      if (options.legacyFlowControl && !binary) {
        const envelope = JSON.parse(bytes.toString());
        if (envelope.message?.type === "hosts.link.open.request") {
          delete envelope.message.flowControl;
          bytes = Buffer.from(JSON.stringify(envelope));
        }
      }
      frames.push({ binary, bytes, direction: "toB" });
      const send = () => {
        if (upstream.readyState === 1) upstream.send(bytes, { binary });
      };
      if (upstream.readyState === 0) pending.push(send);
      else send();
    });
    upstream.on("message", (data, binary) => {
      const bytes = Buffer.from(data as Buffer);
      frames.push({ binary, bytes, direction: "fromB" });
      if (downstream.readyState === 1) downstream.send(bytes, { binary });
    });
    upstream.on("error", () => downstream.close());
    upstream.on("close", () => downstream.close());
    downstream.on("close", () => upstream.close());
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanup.push(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing wire port");
  return {
    connection: `127.0.0.1:${address.port}`,
    frames,
    connections: () => connections,
    active: () => wss.clients.size,
    drop: () => {
      for (const socket of wss.clients) socket.terminate();
    },
  };
}

test("a resumed physical link re-admits every logical session under its current grant ceiling", async () => {
  const b = await daemon();
  const parent = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: "physical-grants",
  });
  cleanup.push(() => parent.close());
  await parent.connect();
  const serverId = parent.getLastServerInfoMessage()!.serverId;
  const logical = new DaemonClient({
    url: "ws://logical/ws",
    clientId: "logical",
    transportFactory: createHostChannelTransport(parent, serverId, "logical", null, true),
  });
  cleanup.push(() => logical.close());
  const connecting = logical.connect();
  expect(() => logical.ensureConnected()).not.toThrow();
  const scoped = createPaseoApi(logical);
  cleanup.push(() => scoped.dispose());
  const initialCall = scoped.workspaces.list();
  await connecting;
  expect((await initialCall).entries).toEqual([]);
  const recoveryCalls: Promise<unknown>[] = [];
  const stopRecovery = logical.subscribeConnectionStatus((state) => {
    if (state.status === "connecting")
      recoveryCalls.push(scoped.workspaces.list().catch((error: unknown) => error));
  });
  cleanup.push(async () => stopRecovery());
  const bytes = Uint8Array.from({ length: 256 * 1024 + 123 }, (_, index) => index % 251);
  const upload = await logical.uploadFile({
    fileName: "routed.bin",
    mimeType: "application/octet-stream",
    bytes,
  });
  expect(upload.error).toBeNull();
  const downloaded = await logical.readFile(
    dirname(upload.file!.path),
    basename(upload.file!.path),
  );
  expect(Buffer.from(downloaded.bytes).equals(bytes)).toBe(true);

  const observed = await scoped.workspaces.list({ subscribe: {} });
  const snapshots: unknown[] = [];
  observed.subscription.subscribe({
    snapshot: (value) => snapshots.push(value),
    update() {},
  });
  const narrowed = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: "physical-grants",
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  cleanup.push(() => narrowed.close());
  await narrowed.connect();
  await expect.poll(() => snapshots.length, { timeout: 15000 }).toBe(2);
  expect(logical.getLastServerInfoMessage()?.permissions).toEqual([
    "daemon.read",
    "workspace.read",
  ]);
  await expect(
    scoped.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    }),
  ).rejects.toMatchObject({ code: "access_denied" });
  const restored = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: "physical-grants",
    reconnect: { enabled: false },
  });
  cleanup.push(() => restored.close());
  await restored.connect();
  await expect.poll(() => snapshots.length, { timeout: 15000 }).toBe(3);
  expect(logical.getLastServerInfoMessage()?.permissions).toContain("workspace.write");
  expect(recoveryCalls.length).toBeGreaterThanOrEqual(2);
  for (const call of recoveryCalls) expect(await call).toMatchObject({ entries: [] });
  await scoped.workspaces.create({
    source: { kind: "directory", path: b.workDir },
  });
});

import { DaemonLinkEndpoint, VirtualHostSocket } from "./index.js";
import { SessionDelivery } from "../session/owned-subscriptions/index.js";
import { sendBoundedPhysicalFrameAndWait } from "../websocket/physical-socket.js";

test("channel output accounts for escaped text, awaits physical drain, and preserves its sibling", async () => {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  const accepted = once(wss, "connection");
  const tcpAccepted = once(http, "connection");
  const receiver = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const received: { binary: boolean; bytes: Buffer }[] = [];
  receiver.on("message", (bytes, binary) =>
    received.push({ bytes: Buffer.from(bytes as Buffer), binary }),
  );
  const [physical] = (await accepted) as [WebSocket];
  const [tcp] = (await tcpAccepted) as [Socket];
  await once(receiver, "open");
  cleanup.push(async () => {
    receiver.terminate();
    physical.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  const delivery = new SessionDelivery(
    async (source, message) => {
      expect(delivery.permits(source, message)).toBe(true);
      await sendBoundedPhysicalFrameAndWait({
        socket: physical,
        frame: JSON.stringify({ type: "session", message }),
        onHighWater: () => {
          throw new Error("Shared link overflowed");
        },
      });
    },
    async (source, frame) => {
      expect(delivery.permitsBinary(source, frame)).toBe(true);
      await sendBoundedPhysicalFrameAndWait({
        socket: physical,
        frame,
        onHighWater: () => {
          throw new Error("Shared link overflowed");
        },
      });
    },
  );
  delivery.attach(physical, true);
  const channels: VirtualHostSocket[] = [];
  const endpoint = new DaemonLinkEndpoint({
    identity: "authenticated",
    permissions: () => ["daemon.read"],
    routed: () => false,
    bufferedAmount: () => physical.bufferedAmount,
    delivery,
    admit: async (socket) => {
      channels.push(socket);
    },
  });
  cleanup.push(async () => {
    endpoint.close();
    await delivery.close();
  });
  for (const channelId of ["slow", "sibling"]) {
    const request = {
      type: "hosts.link.open.request" as const,
      requestId: channelId,
      channelId,
    };
    await delivery.request(physical, request, () => endpoint.dispatch(request));
  }
  await expect(channels[0]!.send('"'.repeat(34 * 1024 * 1024))).rejects.toThrow(
    "Host channel output limit reached",
  );
  expect(channels[0]!.readyState).toBe(3);
  expect(physical.readyState).toBe(1);
  await channels[1]!.send("sibling-before");
  await expect
    .poll(() => received.some((frame) => !frame.binary && frame.bytes.includes("sibling-before")), {
      timeout: 10000,
    })
    .toBe(true);
  receiver.pause();
  // Hold real physical writes independently of the OS receive-buffer size.
  // A paused receiver alone can still accept the entire frame on Windows.
  tcp.cork();
  let completed = false;
  const bytes = new Uint8Array(8 * 1024 * 1024).fill(173);
  const pending = channels[1]!.send(bytes).then(() => {
    completed = true;
    return undefined;
  });
  await expect.poll(() => physical.bufferedAmount, { timeout: 10000 }).toBeGreaterThan(0);
  expect(completed).toBe(false);
  expect(physical.bufferedAmount).toBeLessThan(64 * 1024 * 1024);
  receiver.resume();
  tcp.uncork();
  await pending;
  await channels[1]!.send("sibling-after");
  await expect
    .poll(() => received.some((frame) => !frame.binary && frame.bytes.includes("sibling-after")), {
      timeout: 10000,
    })
    .toBe(true);
  const binary = received.find((frame) => frame.binary)!;
  expect(Buffer.from(decodeHostRouteFrame(binary.bytes)!.payload).equals(bytes)).toBe(true);
  expect(wss.clients.size).toBe(1);
});

import { existsSync } from "node:fs";
test.skipIf(process.platform !== "linux" || !existsSync("/usr/sbin/sshd"))(
  "real SSH shares one tunnel across scopes and owns fresh attempts after recovery",
  async () => {
    const root = await createTempDir("hosts-ssh-");
    cleanup.push(() => removeTempDir(root));
    const run = promisify(execFile);
    for (const name of ["host", "client"])
      await run("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", join(root, name)]);
    const authorized = await readFile(join(root, "client.pub"));
    await writeFile(join(root, "authorized_keys"), authorized);
    const portServer = createServer();
    portServer.listen(0, "127.0.0.1");
    await once(portServer, "listening");
    const address = portServer.address();
    if (!address || typeof address === "string") throw new Error("Missing SSH port");
    await new Promise<void>((resolve) => portServer.close(() => resolve()));
    await writeFile(
      join(root, "sshd_config"),
      `Port ${address.port}\nListenAddress 127.0.0.1\nHostKey ${root}/host\nPidFile ${root}/pid\nAuthorizedKeysFile ${root}/authorized_keys\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nAllowTcpForwarding yes\n`,
    );
    await writeFile(
      join(root, "ssh"),
      `#!/bin/sh\nprintf 'attempt\\n' >> '${root}/attempts'\nexec /usr/bin/ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile='${root}/known_hosts' -i '${root}/client' "$@"\n`,
    );
    await chmod(join(root, "ssh"), 0o700);
    const originalPath = process.env.PATH;
    process.env.PATH = `${root}:${originalPath}`;
    cleanup.push(async () => {
      process.env.PATH = originalPath;
    });
    const b = await createTestPaseoDaemon({
      auth: { password: hashSync("ssh-password", 4) },
    });
    cleanup.push(() => b.close());
    const a = await daemon();
    const { paseo, client } = await api(a);
    const host = await paseo.hosts.add({
      connection: `ssh://${userInfo().username}@127.0.0.1:${address.port}?daemonPort=${b.port}&password=ssh-password`,
    });
    await expect
      .poll(async () => (await paseo.hosts.list()).hosts[0]?.status, {
        timeout: 10000,
      })
      .toBe("offline");
    const sshd = spawn("/usr/sbin/sshd", [
      "-D",
      "-f",
      join(root, "sshd_config"),
      "-E",
      join(root, "sshd.log"),
    ]);
    cleanup.push(async () => {
      sshd.kill();
    });
    await online(paseo);
    const attempts = async () =>
      (await readFile(join(root, "attempts"), "utf8")).trim().split("\n").length;
    const before = await attempts();
    const first = await paseo.hosts.client(b.daemon.getServerId());
    const sibling = await paseo.hosts.client(b.daemon.getServerId());
    expect((await sibling.workspaces.list()).entries).toEqual([]);
    expect(await attempts()).toBe(before);
    await first.dispose();
    expect((await sibling.workspaces.list()).entries).toEqual([]);
    expect(await attempts()).toBe(before);
    const workspace = await sibling.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const terminal = await workspace.terminals.create({
      command: process.execPath,
      args: ["-e", "process.stdin.on('data', data => process.stdout.write(data))"],
    });
    const stream = await RoutePeer.open(client, b.daemon.getServerId());
    await stream.subscribeTerminal(terminal.id);
    stream.input("SSH_BINARY_BEFORE\n");
    await expect.poll(() => stream.output(), { timeout: 10000 }).toContain("SSH_BINARY_BEFORE");
    await stream.close();
    expect(await attempts()).toBe(before);

    await paseo.hosts.update(host.registrationId, { enabled: false });
    await paseo.hosts.update(host.registrationId, { enabled: true });
    await online(paseo);
    await expect
      .poll(
        async () => {
          try {
            return (await sibling.workspaces.list()).entries.length;
          } catch {
            return -1;
          }
        },
        { timeout: 15000 },
      )
      .toBe(1);
    expect(await attempts()).toBe(before + 1);
    const resumed = await RoutePeer.open(client, b.daemon.getServerId());
    await resumed.subscribeTerminal(terminal.id);
    resumed.input("SSH_BINARY_AFTER\n");
    await expect.poll(() => resumed.output(), { timeout: 10000 }).toContain("SSH_BINARY_AFTER");
    await resumed.close();
    await terminal.kill();
    expect(await attempts()).toBe(before + 1);
    await sibling.dispose();
    await paseo.hosts.update(host.registrationId, { enabled: false });
    await writeFile(join(root, "authorized_keys"), "");
    await paseo.hosts.update(host.registrationId, { enabled: true });
    await expect
      .poll(async () => (await paseo.hosts.list()).hosts[0]?.error?.code, {
        timeout: 15000,
      })
      .toBe("authentication_failed");
    expect((await paseo.hosts.list()).hosts[0]?.nextRetryAt).toBeNull();
    await writeFile(join(root, "authorized_keys"), authorized);
    await paseo.hosts.update(host.registrationId, { enabled: true });
    await online(paseo);
  },
  60000,
);

test("malformed routing headers terminate their physical source and leave the daemon usable", async () => {
  const b = await daemon();
  const socket = new WebSocket(`ws://127.0.0.1:${b.port}/ws`);
  cleanup.push(async () => socket.terminate());
  await once(socket, "open");
  const info = once(socket, "message");
  socket.send(
    JSON.stringify({
      type: "hello",
      clientId: "malformed-route",
      clientType: "cli",
      protocolVersion: 1,
      capabilities: { owned_subscriptions: true },
    }),
  );
  await info;
  const opened = once(socket, "message");
  socket.send(
    JSON.stringify({
      type: "session",
      message: {
        type: "hosts.link.open.request",
        requestId: "channel",
        channelId: "channel",
      },
    }),
  );
  const [response] = await opened;
  expect(JSON.parse(String(response)).message.type).toBe("hosts.link.open.response");
  const closed = once(socket, "close");
  socket.send(new Uint8Array([0x30, 0, 3, 97]));
  expect((await closed)[0]).toBe(1008);
  expect((await (await api(b)).paseo.workspaces.list()).entries).toEqual([]);
});

test("cancelling a logical scope during admission settles it and releases its owned channel", async () => {
  const source = {};
  const messages: SessionOutboundMessage[] = [];
  const delivery = new SessionDelivery((_source, message) => {
    messages.push(message);
  });
  delivery.attach(source, true);
  let pendingSocket: VirtualHostSocket | undefined;
  const endpoint = new DaemonLinkEndpoint({
    identity: "physical",
    permissions: () => ["daemon.read"],
    routed: () => false,
    bufferedAmount: () => 0,
    delivery,
    admit: (socket) =>
      new Promise<void>((resolve) => {
        pendingSocket = socket;
        socket.once("close", resolve);
      }),
  });
  const open = {
    type: "hosts.link.open.request" as const,
    requestId: "pending",
    channelId: "logical-scope",
  };
  const acquiring = delivery.request(source, open, () => endpoint.dispatch(open));
  expect(pendingSocket).toBeDefined();
  const cancel = {
    type: "hosts.route.close.request" as const,
    scopeId: "logical-scope",
  };
  expect(endpoint.handles(cancel)).toBe(true);
  await delivery.request(source, cancel, () => endpoint.dispatch(cancel));
  await acquiring;
  expect(pendingSocket!.readyState).toBe(3);
  expect(messages.some((message) => message.type === "hosts.link.open.response")).toBe(false);
  expect(messages.filter((message) => message.type === "hosts.route.closed")).toHaveLength(1);
  endpoint.close();
  await delivery.close();
});

test("an existing bound lead discovers and creates an independent lead on a newly connected host", async () => {
  let launch: { url: string; headers?: Record<string, string> } | undefined;
  const parentPrompts: string[] = [];
  const a = await daemon({
    agentClients: createTestAgentClients({
      supportsMcpServers: true,
      beforeCreateSession: async (config) => {
        const server = config.mcpServers?.paseo;
        if (server?.type !== "http") return;
        if (config.title === "Coordinator") launch = server;
      },
      onStartTurn: (prompt, config) => {
        if (config.title === "Coordinator") parentPrompts.push(JSON.stringify(prompt));
      },
    }),
  });
  const b = await daemon();
  const { paseo, client } = await api(a);
  const bApi = await api(b);
  const originWorkspace = await paseo.workspaces.create({
    source: { kind: "directory", path: a.workDir },
  });
  const parent = await client.createAgent({
    provider: "claude",
    cwd: a.workDir,
    workspaceId: originWorkspace.id,
    title: "Coordinator",
    labels: { "paseo.role": "assistant" },
  });
  expect(launch?.headers?.Authorization).toBeTruthy();
  const mcp = new Client({ name: "independent-fleet-lead", version: "1" });
  cleanup.push(() => mcp.close());
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(launch!.url), {
      requestInit: { headers: launch!.headers },
    }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await mcp.callTool({ name, arguments: args });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    return z.record(z.string(), z.unknown()).parse(response.structuredContent);
  };
  const ordinary = await call("list_hosts");
  expect(ordinary).toMatchObject({ hosts: [] });
  expect(ordinary).not.toHaveProperty("resources");
  expect(await call("list_hosts", { includeResources: true })).toMatchObject({
    resources: { slots: expect.any(Number), jobs: expect.any(Number), waiting: 0 },
  });
  const {
    self: { serverId },
  } = await bApi.paseo.hosts.list();
  const registration = {
    connection: `127.0.0.1:${b.port}`,
    expectedServerId: serverId,
    label: "Fleet B",
  };
  const saved = await paseo.hosts.add(registration);
  await expect(paseo.hosts.add(registration)).resolves.toMatchObject({
    registrationId: saved.registrationId,
  });
  await online(paseo);
  expect(await call("list_hosts")).toMatchObject({
    hosts: [{ serverId, status: "online" }],
  });
  const { workspaceId } = await call("create_workspace", {
    serverId,
    isolation: "local",
    path: b.workDir,
    forProjectLead: true,
    title: "Destination project",
  });
  const input = {
    serverId,
    workspaceId,
    title: "Remote independent lead",
    provider: "claude/sonnet",
  };
  const remote = await call("create_project_lead", input);
  expect(remote).toMatchObject({
    serverId,
    workspaceId,
    managedByCaller: true,
    modeId: "auto",
  });
  expect(await call("create_project_lead", input)).toMatchObject({
    agentId: remote.agentId,
    modeId: "auto",
  });
  expect(await call("list_project_leads")).toMatchObject({
    leads: [{ serverId, agentId: remote.agentId, workspaceId, title: input.title }],
  });
  await paseo.hosts.update(saved.registrationId, { enabled: false });
  expect(await call("list_project_leads")).toMatchObject({
    leads: [{ serverId, agentId: remote.agentId, status: "unavailable" }],
  });
  await paseo.hosts.update(saved.registrationId, { enabled: true });
  await online(paseo);
  const lead = (await bApi.client.fetchAgent(String(remote.agentId)))?.agent;
  expect(lead?.labels).toEqual({ "paseo.role": "assistant" });
  expect(lead?.workspaceId).toBe(workspaceId);
  expect(lead?.currentModeId).toBe("auto");
  const duplicate = await mcp.callTool({
    name: "create_project_lead",
    arguments: { ...input, title: "Different lead" },
  });
  expect(duplicate.isError).toBe(true);
  await call("send_agent_prompt", {
    serverId,
    agentId: remote.agentId,
    prompt: "Read-only independent lead smoke",
  });
  await expect
    .poll(() => parentPrompts.join("\n"), { timeout: 12000 })
    .toContain(`Agent ${remote.agentId}`);
  const otherDirectory = join(b.workDir, "other-lead");
  await mkdir(otherDirectory);
  const existing = await bApi.client.createAgent({
    provider: "claude",
    cwd: otherDirectory,
    title: "Existing lead",
    model: "sonnet",
    labels: { "paseo.role": "assistant" },
  });
  const modelUpdate = {
    name: "update_agent",
    arguments: { agentId: existing.id, serverId, settings: { model: "haiku" } },
  };
  const unlinked = await mcp.callTool(modelUpdate);
  expect(unlinked.isError, JSON.stringify(unlinked)).not.toBe(true);
  expect((await bApi.client.fetchAgent(existing.id))?.agent.model).toBe("haiku");
  const link = { projectLeadId: existing.id, serverId, linked: true };
  await expect(client.updateAgent(parent.id, { projectLeadLink: link })).rejects.toThrow(
    "Authenticated owner permission",
  );
  const owner = new DaemonClient({
    url: `ws://127.0.0.1:${a.port}/ws`,
    clientId: crypto.randomUUID(),
    socketPath: a.ownerEndpoint,
  });
  await owner.connect();
  cleanup.push(() => owner.close());
  await owner.updateAgent(parent.id, { projectLeadLink: link });
  expect(await call("list_project_leads")).toMatchObject({
    leads: expect.arrayContaining([
      {
        serverId,
        agentId: existing.id,
        title: "Existing lead",
        workspaceId: existing.workspaceId,
        status: expect.any(String),
      },
    ]),
  });
  const wrongModel = await mcp.callTool({
    ...modelUpdate,
    arguments: {
      ...modelUpdate.arguments,
      settings: { model: "not-an-available-model" },
    },
  });
  expect(wrongModel.isError).toBe(true);
  expect(JSON.stringify(wrongModel)).toContain("not selectable");
  const before = (await bApi.client.fetchAgent(existing.id))!.agent;
  expect(await call(modelUpdate.name, modelUpdate.arguments)).toMatchObject({
    success: true,
    agentId: existing.id,
    serverId,
    provider: before.provider,
    model: "haiku",
  });
  expect((await bApi.client.fetchAgent(existing.id))?.agent).toMatchObject({
    id: before.id,
    workspaceId: before.workspaceId,
    provider: before.provider,
    model: "haiku",
    lastUserMessageAt: before.lastUserMessageAt,
    currentModeId: before.currentModeId,
    ...(before.persistence ? { persistence: { sessionId: before.persistence.sessionId } } : {}),
  });
  const unrelatedSettings = await mcp.callTool({
    ...modelUpdate,
    arguments: {
      ...modelUpdate.arguments,
      name: "Do not rename",
      workRole: { kind: "lead" },
    },
  });
  expect(unrelatedSettings.isError).toBe(true);
  expect((await bApi.client.fetchAgent(existing.id))?.agent.title).toBe("Existing lead");
  const unlink = "unlink_project_lead";
  const linkAddress = { agentId: existing.id, serverId };
  expect(await call(unlink, { ...linkAddress, serverId: "wrong-host" })).toMatchObject({
    removed: false,
  });
  expect(await call("list_project_leads")).toMatchObject({
    leads: expect.arrayContaining([expect.objectContaining(linkAddress)]),
  });
  expect(await call(unlink, linkAddress)).toEqual({
    ...linkAddress,
    removed: true,
  });
  expect(await call(unlink, linkAddress)).toEqual({
    ...linkAddress,
    removed: false,
  });
  expect(await call("list_project_leads")).toMatchObject({
    leads: [{ agentId: remote.agentId }],
  });
  expect((await bApi.client.fetchAgent(existing.id))?.agent).toMatchObject({
    id: before.id,
    workspaceId: before.workspaceId,
    provider: before.provider,
    model: "haiku",
    title: "Existing lead",
    labels: { "paseo.role": "assistant" },
  });

  // A disappeared destination is still removable by exact stored host + agent ID.
  await owner.updateAgent(parent.id, { projectLeadLink: link });
  await bApi.client.deleteAgent(existing.id);
  expect(await call("list_project_leads")).toMatchObject({
    leads: expect.arrayContaining([
      expect.objectContaining({
        ...linkAddress,
        status: "unavailable",
      }),
    ]),
  });
  expect(await call(unlink, linkAddress)).toEqual({
    ...linkAddress,
    removed: true,
  });
  expect(await call("list_project_leads")).toMatchObject({
    leads: [{ agentId: remote.agentId }],
  });
  const explicitDir = join(b.workDir, "explicit-review-lead");
  await mkdir(explicitDir);
  const { workspaceId: explicitWorkspaceId } = await call("create_workspace", {
    serverId,
    isolation: "local",
    path: explicitDir,
    forProjectLead: true,
    title: "Explicit mode",
  });
  const explicitRequest = {
    ...input,
    workspaceId: explicitWorkspaceId,
    modeId: "default",
  };
  const explicit = await call("create_project_lead", explicitRequest);
  expect(explicit.modeId).toBe("default");
  expect((await bApi.client.fetchAgent(String(explicit.agentId)))?.agent.currentModeId).toBe(
    "default",
  );
  expect(await call("create_project_lead", explicitRequest)).toMatchObject({
    agentId: explicit.agentId,
    modeId: "default",
  });

  // No destination request is required when the target host is no longer registered.
  await owner.removeHost(saved.registrationId);
  expect(await call("list_project_leads")).toMatchObject({
    leads: expect.arrayContaining([
      expect.objectContaining({
        agentId: explicit.agentId,
        status: "unavailable",
      }),
    ]),
  });
  expect(await call(unlink, { agentId: explicit.agentId, serverId })).toEqual({
    agentId: explicit.agentId,
    serverId,
    removed: true,
  });
  expect(await call("list_project_leads")).toMatchObject({
    leads: [{ agentId: remote.agentId, status: "unavailable" }],
  });
  expect((await bApi.client.fetchAgent(String(explicit.agentId)))?.agent.currentModeId).toBe(
    "default",
  );
}, 60000);

test(
  "agent MCP discovers hosts, creates children on self and B, and notifies their parent",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    const a = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt, config) => {
          if (config.title === "Fleet parent") parentPrompts.push(JSON.stringify(prompt));
        },
      }),
    });
    const b = await daemon();
    const { paseo, client: aClient } = await api(a);
    await paseo.hosts.add({
      connection: `127.0.0.1:${b.port}`,
      label: "Fleet B",
    });
    const directory = await online(paseo);
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "bypassPermissions" },
      title: "Fleet parent",
    });
    const mcp = new Client({ name: "fleet-delegation", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a, parent.id));
    const result = await mcp.callTool({ name: "list_hosts", arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      self: { serverId: directory.self.serverId },
      hosts: [
        expect.objectContaining({
          serverId: directory.hosts[0]!.serverId,
          label: "Fleet B",
        }),
      ],
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await mcp.callTool({ name, arguments: args });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      return z.record(z.string(), z.unknown()).parse(response.structuredContent);
    };
    const serverId = directory.hosts[0]!.serverId!;
    const destination = await call("create_workspace", {
      serverId,
      isolation: "local",
      path: b.workDir,
      title: "Destination workspace",
    });
    expect(await call("list_workspaces", { serverId })).toMatchObject({
      serverId,
      workspaces: [expect.objectContaining({ workspaceId: destination.workspaceId })],
    });
    expect(
      await call("inspect_workspace", {
        serverId,
        workspaceId: destination.workspaceId,
      }),
    ).toMatchObject({
      serverId,
      workspaceId: destination.workspaceId,
      cwd: b.workDir,
    });
    expect(await call("inspect_workspace", {})).toMatchObject({
      serverId: directory.self.serverId,
      workspaceId: workspace.id,
      cwd: a.workDir,
    });
    const self = await call("create_agent", {
      title: "Self child",
      provider: "claude/claude-test",
      initialPrompt: "Finish local delegation",
    });
    const remote = await call("create_agent", {
      serverId,
      workspaceId: destination.workspaceId,
      title: "B child",
      provider: "claude/claude-test",
      initialPrompt: "Finish destination delegation",
    });
    expect(self.serverId).toBe(directory.self.serverId);
    expect(remote.serverId).toBe(serverId);
    const bApi = await api(b);
    expect(
      (await bApi.paseo.agents.ref(String(remote.agentId)).refresh())?.agent.labels,
    ).toMatchObject({
      "paseo.parent-agent-id": parent.id,
      "paseo.parent-server-id": directory.self.serverId,
    });
    await expect
      .poll(() => parentPrompts.join("\n"), { timeout: 10000 })
      .toContain(`Agent ${self.agentId}`);
    await expect
      .poll(() => parentPrompts.join("\n"), { timeout: 10000 })
      .toContain(`Agent ${remote.agentId}`);
    expect(parentPrompts.join("\n")).toContain(`Server: ${serverId}`);
    expect(parentPrompts.join("\n")).toContain(`Server: ${directory.self.serverId}`);

    await aClient.createAgent({
      agentId: String(remote.agentId),
      provider: "claude",
      model: "claude-test",
      cwd: a.workDir,
      workspaceId: workspace.id,
      title: "Unrelated equal ID on A",
    });
    expect(await call("get_agent_status", { serverId, agentId: remote.agentId })).toMatchObject({
      serverId,
      snapshot: { id: remote.agentId, title: "B child", cwd: b.workDir },
    });
    expect(await call("get_agent_status", { agentId: remote.agentId })).toMatchObject({
      serverId: directory.self.serverId,
      snapshot: { title: "Unrelated equal ID on A" },
    });
    const beforeFollowup = parentPrompts.filter((prompt) =>
      prompt.includes(`Agent ${remote.agentId}`),
    ).length;
    expect(beforeFollowup).toBe(1);
    expect(
      await call("send_agent_prompt", {
        serverId,
        agentId: remote.agentId,
        prompt: "REMOTE_FOLLOWUP_MARKER",
        sessionMode: "full-access",
      }),
    ).toMatchObject({
      success: true,
      serverId,
      guidance: expect.stringContaining("notified"),
    });
    await bApi.client.waitForFinish(String(remote.agentId), 10000);
    expect(await call("get_agent_activity", { serverId, agentId: remote.agentId })).toMatchObject({
      serverId,
      agentId: remote.agentId,
      currentModeId: "full-access",
      content: expect.stringContaining("REMOTE_FOLLOWUP_MARKER"),
    });
    expect(await call("list_agents", { serverId })).toMatchObject({
      serverId,
      agents: expect.arrayContaining([
        expect.objectContaining({
          agentId: remote.agentId,
          title: "B child",
          cwd: b.workDir,
        }),
      ]),
    });
    expect(await call("list_agents", {})).toMatchObject({
      serverId: directory.self.serverId,
      agents: expect.arrayContaining([
        expect.objectContaining({
          agentId: remote.agentId,
          title: "Unrelated equal ID on A",
          cwd: a.workDir,
        }),
      ]),
    });
    await expect
      .poll(
        () => parentPrompts.filter((prompt) => prompt.includes(`Agent ${remote.agentId}`)).length,
        { timeout: 10000 },
      )
      .toBe(2);
    expect(
      parentPrompts.findLast((prompt) => prompt.includes(`Agent ${remote.agentId}`)),
    ).toContain(`Server: ${serverId}`);
    expect((await aClient.fetchAgent(String(remote.agentId)))?.agent.lastUserMessageAt).toBeNull();
    expect(JSON.stringify(await aClient.fetchAgentTimeline(String(remote.agentId)))).not.toContain(
      "REMOTE_FOLLOWUP_MARKER",
    );

    for (const selector of [{}, { serverId: directory.self.serverId }]) {
      expect(await call("get_agent_status", { ...selector, agentId: self.agentId })).toMatchObject({
        serverId: directory.self.serverId,
        snapshot: { title: "Self child" },
      });
      const previous = parentPrompts.filter((prompt) =>
        prompt.includes(`Agent ${self.agentId}`),
      ).length;
      expect(
        await call("send_agent_prompt", {
          ...selector,
          agentId: self.agentId,
          prompt: "SELF_FOLLOWUP_MARKER",
        }),
      ).toMatchObject({
        success: true,
        serverId: directory.self.serverId,
        deliveryStatus: "queued",
      });
      await aClient.waitForFinish(String(self.agentId), 10000);
      expect(
        await call("get_agent_activity", {
          ...selector,
          agentId: self.agentId,
        }),
      ).toMatchObject({
        serverId: directory.self.serverId,
        content: expect.stringContaining("SELF_FOLLOWUP_MARKER"),
      });
      expect(await call("list_agents", selector)).toMatchObject({
        serverId: directory.self.serverId,
        agents: expect.arrayContaining([
          expect.objectContaining({
            agentId: self.agentId,
            title: "Self child",
          }),
        ]),
      });
      await expect
        .poll(
          () => parentPrompts.filter((prompt) => prompt.includes(`Agent ${self.agentId}`)).length,
          { timeout: 10000 },
        )
        .toBe(previous + 1);
    }
  },
);

test(
  "a background caller's MCP and SDK children and workspaces on B are background unless it overrides",
  { timeout: 30000 },
  async () => {
    const a = await daemon();
    const b = await daemon();
    const { paseo } = await api(a);
    await paseo.hosts.add({
      connection: `127.0.0.1:${b.port}`,
      label: "Fleet B",
    });
    const directory = await online(paseo);
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test" },
      title: "Background parent",
      background: true,
    });
    const mcp = new Client({ name: "background-delegation", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a, parent.id));
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await mcp.callTool({ name, arguments: args });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      return z.record(z.string(), z.unknown()).parse(response.structuredContent);
    };
    const serverId = directory.hosts[0]!.serverId!;
    const hidden = await call("create_workspace", {
      serverId,
      isolation: "local",
      path: b.workDir,
      title: "Inherited workspace",
    });
    const helper = await call("create_agent", {
      serverId,
      workspaceId: hidden.workspaceId,
      title: "Inherited helper",
      provider: "claude/claude-test",
      initialPrompt: "Summarize",
    });
    const visible = await call("create_agent", {
      serverId,
      workspaceId: hidden.workspaceId,
      title: "Visible helper",
      provider: "claude/claude-test",
      initialPrompt: "Summarize",
      background: false,
    });

    const bApi = await api(b);
    const workspaces = await bApi.client.fetchWorkspaces({
      includeBackground: true,
    });
    expect(workspaces.entries.find((entry) => entry.id === hidden.workspaceId)).toMatchObject({
      background: true,
    });
    const snapshot = async (agentId: unknown) =>
      (await bApi.paseo.agents.ref(String(agentId)).refresh())?.agent;
    expect(await snapshot(helper.agentId)).toMatchObject({ background: true });
    expect((await snapshot(visible.agentId))?.background).toBeUndefined();

    const sdkChild = await bApi.paseo.workspaces.ref(String(hidden.workspaceId)).agents.create({
      config: { provider: "claude/claude-test" },
      title: "SDK helper",
      parent,
    });
    expect(sdkChild.current()).toMatchObject({ background: true });
  },
);

test(
  "remote agent reports, local CLI sends and automatic completion reach the same recipient",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    let childTurn = 0;
    const childStarted = Promise.withResolvers<void>();
    const finishChild = Promise.withResolvers<void>();
    cleanup.push(async () => {
      finishChild.resolve();
    });
    const a = await daemon({
      logger: completionLogger(),
      agentClients: createTestAgentClients({
        onStartTurn: (prompt, config) => {
          if (config.title === "Batch parent")
            parentPrompts.push(typeof prompt === "string" ? prompt : JSON.stringify(prompt));
        },
      }),
    });
    const b = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: () => {
          if (++childTurn === 1) childStarted.resolve();
        },
        beforeTurnComplete: () => (childTurn === 1 ? finishChild.promise : Promise.resolve()),
      }),
    });
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    await destination.paseo.hosts.add({ connection: `127.0.0.1:${a.port}` });
    const aDirectory = await online(origin.paseo);
    const bDirectory = await online(destination.paseo);
    const aId = aDirectory.self.serverId;
    const bId = bDirectory.self.serverId;
    const aWorkspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const bWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const parent = await aWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Batch parent",
    });
    const child = await bWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Batch child",
      labels: {
        "paseo.parent-agent-id": parent.id,
        "paseo.parent-server-id": aId,
      },
    });
    const caller = async (host: TestPaseoDaemon, agentId: string) => {
      const mcp = new Client({ name: "batching-agent", version: "1" });
      await mcp.connect(mcpTransport(host, agentId));
      cleanup.push(() => mcp.close());
      return mcp;
    };
    const parentMcp = await caller(a, parent.id);
    const childMcp = await caller(b, child.id);
    const task = await parentMcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId: bId,
        agentId: child.id,
        prompt: "Do the delegated task",
      },
    });
    expect(task.isError).not.toBe(true);
    expect(task.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining('"deliveryStatus":"queued"'),
      }),
    ]);
    expect(task.structuredContent).toMatchObject({
      success: true,
      deliveryStatus: "queued",
      serverId: bId,
    });
    // An idle recipient must not report old idle as completion of its queued task.
    expect((await destination.client.waitForFinish(child.id, 50)).status).toBe("timeout");
    await childStarted.promise;
    const report = await childMcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId: aId,
        agentId: parent.id,
        prompt: "REMOTE_REPORT <ready>",
        notifyOnFinish: false,
      },
    });
    expect(report.isError).not.toBe(true);
    expect(report.structuredContent).toMatchObject({
      deliveryStatus: "queued",
      serverId: aId,
    });
    // A CLI process can take longer than the two-second quiet window to start.
    // Exercise each delivery across windows; delivery.test.ts owns batching with a clock.
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(1);
    expect(parentPrompts[0]).toMatch(/^REMOTE_REPORT <ready>\n\n<paseo-message /);

    const cli = await promisify(execFile)(
      process.execPath,
      [
        "--conditions=source",
        "--import",
        "tsx",
        fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
        "--host",
        `127.0.0.1:${a.port}`,
        "send",
        parent.id,
        "LOCAL_CLI_REPORT",
        "--no-wait",
        "--json",
      ],
      {
        env: { ...process.env, PASEO_AGENT_ID: parent.id },
        timeout: 15000,
      },
    );
    expect(JSON.parse(cli.stdout)).toMatchObject({ status: "queued" });
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(2);
    expect(parentPrompts[1]).toContain("LOCAL_CLI_REPORT");
    const receiptStates = async () => {
      const directory = join(a.paseoHome, "agent-requests");
      const receipts = await Promise.all(
        (await readdir(directory))
          .filter((file) => file.endsWith(".json"))
          .map(async (file) => JSON.parse(await readFile(join(directory, file), "utf8"))),
      );
      return receipts
        .filter(
          (receipt) => receipt.agentId === parent.id && typeof receipt.fingerprint === "string",
        )
        .map((receipt) => receipt.state)
        .sort();
    };
    finishChild.resolve();
    // The child already reported to the parent during turn 1, so finishing that turn does not
    // queue a duplicate `finished` notice.
    await expect
      .poll(async () => (await destination.client.fetchAgent(child.id))?.agent?.status, {
        timeout: 10000,
      })
      .toBe("idle");
    await expect
      .poll(receiptStates, {
        timeout: 10000,
        message: "Parent accepted the batch; waiting for durable receipt commits",
      })
      .toEqual(["completed", "completed"]);
    expect(parentPrompts).toHaveLength(2);

    // A follow-up turn that finishes without calling send_agent_prompt still sends automatic completion.
    const followUp = await parentMcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId: bId,
        agentId: child.id,
        prompt: "Finish without reporting",
      },
    });
    expect(followUp.isError).not.toBe(true);
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(3);
    expect(parentPrompts[2]).toContain('event="finished"');
    expect(parentPrompts[2]).toContain(`source-agent-id="${child.id}"`);
    const timeline = await origin.client.fetchAgentTimeline(parent.id);
    const delivered = timeline.entries.flatMap((row) =>
      row.item.type === "tool_call" && row.item.callId.startsWith("paseo-agent-message:")
        ? [row.item]
        : [],
    );
    expect(
      delivered.map(({ name, agentMessage, detail }) => [
        name,
        agentMessage?.sender.id,
        agentMessage?.sender.serverId,
        detail.type === "plain_text" ? detail.label : undefined,
      ]),
    ).toEqual([
      ["agent_message", child.id, bId, undefined],
      ["agent_message", parent.id, undefined, undefined],
      ["agent_finished", undefined, undefined, "Batch child"],
    ]);
    expect(delivered[0]!.agentMessage!.text).toBe("REMOTE_REPORT <ready>");
    expect(timeline.entries.filter((row) => row.item.type === "user_message")).toEqual([]);

    const human = await aWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Human recipient",
    });
    expect(await origin.client.sendAgentMessage(human.id, "HUMAN_PROMPT")).toEqual({});
    expect(
      (await origin.client.fetchAgentTimeline(human.id)).entries.some(
        (row) => row.item.type === "user_message" && row.item.text === "HUMAN_PROMPT",
      ),
    ).toBe(true);
  },
);

test(
  "remote top-level sends set the mode through the existing RPC before sending",
  { timeout: 15000 },
  async () => {
    const a = await daemon();
    const b = await daemon();
    const wire = await hostWire(b);
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: wire.connection });
    const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
    const workspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const agent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "default" },
      title: "Human mode recipient",
    });
    const mcp = new Client({ name: "human-mode-send", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a));
    const response = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId,
        agentId: agent.id,
        prompt: "Human task",
        sessionMode: "full-access",
      },
    });
    expect(response.isError).not.toBe(true);
    expect((await destination.client.fetchAgent(agent.id))?.agent.currentModeId).toBe(
      "full-access",
    );
    const requests = wire.frames
      .filter((frame) => frame.direction === "toB" && !frame.binary)
      .flatMap((frame) => {
        const outer = JSON.parse(frame.bytes.toString());
        if (outer.type !== "session" || outer.message.type !== "hosts.route.frame.request")
          return [];
        const inner = JSON.parse(outer.message.data);
        return inner.type === "session" ? [inner.message] : [];
      })
      .filter(
        (message) =>
          message.type === "set_agent_mode_request" ||
          message.type === "send_agent_message_request",
      );
    expect(requests.map((message) => message.type)).toEqual([
      "set_agent_mode_request",
      "send_agent_message_request",
    ]);
    expect(requests[1]).not.toHaveProperty("sessionMode");
    const queued = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId,
        agentId: agent.id,
        prompt: "Queued human task",
        activeTurnBehavior: "queue",
      },
    });
    expect(queued.isError).not.toBe(true);
    expect(queued.structuredContent).toMatchObject({
      success: true,
      deliveryStatus: "queued",
      guidance: expect.stringContaining(
        "A separate steer or interrupt sends its own prompt and leaves this prompt queued.",
      ),
    });
  },
);

test(
  "durable remote finish intent survives origin restart and unavailable-host recovery",
  { timeout: 60000 },
  async () => {
    const root = await createTempDir("durable-remote-origin-");
    cleanup.push(() => removeTempDir(root));
    const parentPrompts: string[] = [];
    const finish = Promise.withResolvers<void>();
    cleanup.push(async () => {
      finish.resolve();
    });
    const b = await daemon({
      agentClients: createTestAgentClients({
        beforeTurnComplete: () => finish.promise,
      }),
    });
    const clients = () =>
      createTestAgentClients({
        onStartTurn: (prompt) => {
          if (String(prompt).includes('kind="agent-notification"'))
            parentPrompts.push(String(prompt));
        },
      });
    const a = await daemon({
      paseoHomeRoot: root,
      cleanup: false,
      agentClients: clients(),
      mcpEnabled: true,
    });
    const origin = await api(a);
    const destination = await api(b);
    const saved = await origin.paseo.hosts.add({
      connection: `127.0.0.1:${b.port}`,
    });
    const directory = await online(origin.paseo);
    const remoteId = directory.hosts[0]!.serverId!;
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Remote parent",
    });
    const mcp = new Client({ name: "durable-remote-parent", version: "1" });
    await mcp.connect(mcpTransport(a, parent.id));
    cleanup.push(() => mcp.close());
    const response = await mcp.callTool({
      name: "create_agent",
      arguments: {
        serverId: remoteId,
        workspaceId: remoteWorkspace.id,
        provider: "claude/claude-test",
        title: "Remote child",
        initialPrompt: "Keep working while origin restarts",
        settings: { modeId: "full-access" },
      },
    });
    expect(response.isError).not.toBe(true);
    const childId = (response.structuredContent as { agentId: string }).agentId;
    expect((await destination.client.fetchAgent(childId))?.agent.status).toBe("running");
    const records = async (home: string) => pendingEdges(home);
    expect(await records(a.paseoHome)).toHaveLength(1);
    // An unavailable saved route must retain intent, including through a restart.
    await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
    await origin.paseo.dispose();
    await origin.client.close();
    await mcp.close();
    await a.close();
    const restarted = await daemon({
      paseoHomeRoot: root,
      cleanup: false,
      agentClients: clients(),
      mcpEnabled: true,
    });
    const recovered = await api(restarted);
    expect(await records(restarted.paseoHome)).toHaveLength(1);
    expect(parentPrompts).toEqual([]);
    expect((await destination.client.fetchAgent(childId))?.agent.status).toBe("running");
    await recovered.paseo.hosts.update(saved.registrationId, { enabled: true });
    await online(recovered.paseo);
    expect(parentPrompts).toEqual([]);
    expect(await records(restarted.paseoHome)).toHaveLength(1);
    finish.resolve();
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain(`Agent ${childId}`);
    expect(parentPrompts[0]).toContain(`Server: ${remoteId}`);
    expect(parentPrompts[0]).toContain('event="finished"');
    await expect.poll(() => records(restarted.paseoHome), { timeout: 5000 }).toEqual([]);
  },
);

test("owner changes the execution mode of only the selected remote session", async () => {
  const a = await daemon({ agentClients: createTestAgentClients() });
  const b = await daemon({ agentClients: createTestAgentClients() });
  const origin = await api(a);
  const destination = await api(b);
  const config = { provider: "codex", modeId: "default" } as const;
  const [local, remote, sibling] = await Promise.all([
    origin.client.createAgent({ ...config, cwd: a.workDir }),
    destination.client.createAgent({ ...config, cwd: b.workDir }),
    destination.client.createAgent({ ...config, cwd: b.workDir }),
  ]);
  await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
  const route = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: "routed-mode-owner",
    reconnect: { enabled: false },
    transportFactory: createHostChannelTransport(
      origin.client,
      serverId,
      "routed-mode-owner",
      null,
    ),
  });
  cleanup.push(() => route.close());
  await route.connect();
  expect(route.getLastServerInfoMessage()?.serverId).toBe(serverId);
  await route.setAgentMode(remote.id, "plan");
  expect((await destination.client.fetchAgent(remote.id))?.agent.currentModeId).toBe("plan");
  expect((await destination.client.fetchAgent(sibling.id))?.agent.currentModeId).toBe("default");
  expect((await origin.client.fetchAgent(local.id))?.agent.currentModeId).toBe("default");
  await b.daemon.agentManager.flush();
  await b.daemon.agentManager.closeAgent(remote.id);
  const reopened = await route.fetchAgent(remote.id);
  expect(reopened?.agent.currentModeId).toBe("plan");
  await route.setAgentMode(remote.id, "default");
  expect((await destination.client.fetchAgent(remote.id))?.agent.currentModeId).toBe("default");
});

test(
  "a remote child without a mode starts in its same-provider caller's mode",
  { timeout: 30000 },
  async () => {
    const a = await daemon({ mcpEnabled: true });
    const b = await daemon();
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const directory = await online(origin.paseo);
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "bypassPermissions" },
      title: "Mode parent",
    });
    const mcp = new Client({ name: "mode-parent", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a, parent.id));
    const remoteMode = async (provider: string, settings?: { modeId: string }) => {
      const response = await mcp.callTool({
        name: "create_agent",
        arguments: {
          serverId: directory.hosts[0]!.serverId,
          workspaceId: remoteWorkspace.id,
          provider,
          title: "Mode child",
          initialPrompt: "Report your mode",
          settings,
        },
      });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      const childId = (response.structuredContent as { agentId: string }).agentId;
      return (await destination.client.fetchAgent(childId))?.agent.currentModeId;
    };

    expect(await remoteMode("claude/claude-test")).toBe("bypassPermissions");
    expect(await remoteMode("claude/claude-test", { modeId: "default" })).toBe("default");
    // Another provider's modes are unknown here, so the destination applies its own default.
    expect(await remoteMode("codex/gpt-5.4")).toBeNull();
  },
);

test(
  "a constrained caller cannot request an unclassified mode on a remote host",
  { timeout: 30000 },
  async () => {
    const clients = createTestAgentClients();
    const catalog = clients.codex!.fetchCatalog.bind(clients.codex);
    // An untiered mode only the destination knows about.
    clients.codex!.fetchCatalog = async (options) => {
      const listed = await catalog(options);
      return {
        ...listed,
        modes: [...listed.modes, { id: "careful", label: "Careful" }],
      };
    };
    const a = await daemon({ mcpEnabled: true });
    const b = await daemon({ agentClients: clients });
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "default" },
      title: "Constrained parent",
    });
    const mcp = new Client({ name: "constrained-parent", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a, parent.id));

    const created = await mcp.callTool({
      name: "create_agent",
      arguments: {
        serverId,
        workspaceId: remoteWorkspace.id,
        provider: "codex/gpt-5.4",
        title: "Remote child",
        initialPrompt: "Reply with OK",
        settings: { modeId: "careful" },
      },
    });
    expect(created.isError).toBe(true);
    expect(JSON.stringify(created)).toContain("unclassified mode");
    const unrelated = await remoteWorkspace.agents.create({
      config: { provider: "codex/gpt-5.4", modeId: "auto" },
      title: "Remote codex",
    });
    const sent = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId,
        agentId: unrelated.id,
        prompt: "Go",
        sessionMode: "careful",
      },
    });
    expect(sent.isError).toBe(true);
    expect((await destination.client.fetchAgent(unrelated.id))?.agent.currentModeId).toBe("auto");
  },
);

const reviewProviders = ["cursor", "claude", "codex", "opencode"] as const;
test.each(
  reviewProviders.flatMap((provider) =>
    reviewProviders.map((worker) => [provider, worker] as const),
  ),
)(
  "%s Lead reviews a remote %s worker across projects and loses management on demotion",
  { timeout: 35_000 },
  async (provider, workerProvider) => {
    const options = { supportsMcpServers: true };
    const clients = {
      ...createTestAgentClients(options),
      cursor: createTestAgentClient("cursor", options),
    };
    const a = await daemon({
      agentClients: clients,
      providerOverrides: {
        cursor: {
          extends: "acp",
          label: "Cursor",
          enabled: true,
          command: ["cursor", "acp"],
        },
      },
    });
    const b = await daemon({
      agentClients: clients,
      providerOverrides: {
        cursor: {
          extends: "acp",
          label: "Cursor",
          enabled: true,
          command: ["cursor", "acp"],
        },
      },
    });
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const remoteServer = (await online(origin.paseo)).hosts[0]!.serverId!;
    const originServer = origin.client.getLastServerInfoMessage()!.serverId;
    const local = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const remote = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const projectId = (await destination.client.findWorkspace(remote.id))!.projectId;
    const lead = await origin.client.createAgent({
      provider,
      cwd: a.workDir,
      workspaceId: local.id,
      labels: { "paseo.role": "assistant" },
    });
    const other = await origin.client.createAgent({
      provider,
      cwd: a.workDir,
      workspaceId: local.id,
      labels: { "paseo.role": "assistant" },
    });
    const issue = (id: string) => {
      const token = a.daemon.agentManager.getAgentMcpToken(id);
      if (!token) throw Error("Missing test agent launch binding");
      return token;
    };
    async function bind(id: string, authenticated: boolean) {
      const mcp = new Client({ name: "scoped-review-test", version: "1" });
      cleanup.push(() => mcp.close());
      await mcp.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${a.port}/_internal/mcp/agents?callerAgentId=${id}`),
          authenticated
            ? {
                requestInit: {
                  headers: { Authorization: "Bearer " + issue(id) },
                },
              }
            : {},
        ),
      );
      return mcp;
    }
    const manager = await bind(lead.id, true);
    await expect(bind(lead.id, false)).rejects.toThrow("Unauthorized");
    const outsider = await bind(other.id, true);
    async function request(prompt: string) {
      const child = await destination.client.createAgent({
        provider: workerProvider,
        cwd: b.workDir,
        workspaceId: remote.id,
        modeId: "always-ask",
        labels: parentAddressLabels({
          serverId: originServer,
          agentId: lead.id,
        }),
        initialPrompt: prompt,
      });
      await expect
        .poll(
          async () =>
            (await destination.client.fetchAgent(child.id))?.agent.pendingPermissions.length,
          { timeout: 10000 },
        )
        .toBe(1);
      const requestId = (await destination.client.fetchAgent(child.id))!.agent
        .pendingPermissions[0]!.id;
      return { agentId: child.id, requestId };
    }
    const safe = await request("NEKO_DELEGATED_REVIEW_FIXTURE");
    const review = (mcp: Client, ref: typeof safe, decision = "allow") =>
      mcp.callTool({
        name: "review_remote_permission",
        arguments: { serverId: remoteServer, ...ref, decision },
      });
    expect(
      (
        await manager.callTool({
          name: "review_remote_permission",
          arguments: { serverId: originServer, ...safe, decision: "allow" },
        })
      ).isError,
    ).toBe(true);
    const archive = (mcp: Client, agentId: string, serverId = remoteServer) =>
      mcp.callTool({ name: "archive_agent", arguments: { serverId, agentId } });
    expect((await archive(manager, safe.agentId)).isError).toBe(true);
    // A verified lead can review a bound discovery request without a per-project opt-in.
    const first = await review(manager, safe);
    expect(first.structuredContent, JSON.stringify(first)).toEqual({
      success: true,
    });
    expect((await review(manager, safe)).isError).toBe(true);
    const second = await request("NEKO_DELEGATED_REVIEW_FIXTURE");
    await destination.client.patchDaemonConfig({
      projectWorkerDelegation: { [projectId]: true },
    });
    // The destination project grant applies equally to the second bound coordinator.
    expect((await review(manager, { ...second, requestId: crypto.randomUUID() })).isError).toBe(
      true,
    );
    expect((await archive(manager, second.agentId)).isError).toBe(true);
    expect(
      (await destination.client.fetchAgent(second.agentId))?.agent.pendingPermissions,
    ).toHaveLength(1);
    const allowed = await review(outsider, second);
    expect(allowed.structuredContent, JSON.stringify(allowed)).toEqual({
      success: true,
    });
    expect(await destination.client.waitForFinish(second.agentId, 7000)).toMatchObject({
      status: "idle",
    });
    expect((await review(manager, second)).isError).toBe(true);

    expect((await archive(manager, second.agentId, originServer)).isError).toBe(true);
    expect((await destination.client.fetchAgent(second.agentId))?.agent.archivedAt).toBeNull();
    await destination.client.patchDaemonConfig({
      projectWorkerDelegation: { [projectId]: false },
    });
    expect((await archive(manager, second.agentId)).structuredContent).toEqual({
      success: true,
    });
    await destination.client.patchDaemonConfig({
      projectWorkerDelegation: { [projectId]: true },
    });
    await b.daemon.agentManager.flush();
    await b.daemon.agentManager.closeAgent(second.agentId);
    const archived = await archive(outsider, second.agentId);
    expect(archived.structuredContent, JSON.stringify(archived)).toEqual({
      success: true,
    });
    const at = (await destination.client.fetchAgent(second.agentId))?.agent.archivedAt;
    expect(at).toBeTruthy();
    expect((await archive(manager, second.agentId)).structuredContent).toEqual({
      success: true,
    });
    expect((await destination.client.fetchAgent(second.agentId))?.agent.archivedAt).toBe(at);

    const localWorker = await origin.client.createAgent({
      provider: workerProvider,
      cwd: a.workDir,
      workspaceId: local.id,
      labels: parentAddressLabels({ serverId: originServer, agentId: lead.id }),
      initialPrompt: "Return a disposable fixture result.",
    });
    await origin.client.waitForFinish(localWorker.id, 7000);
    expect((await archive(outsider, localWorker.id, originServer)).structuredContent).toEqual({
      success: true,
    });
    expect((await archive(manager, other.id, originServer)).structuredContent).toEqual({
      success: true,
    });
    expect((await origin.client.fetchAgent(other.id))?.agent.archivedAt).toBeTruthy();
    expect((await archive(manager, localWorker.id, originServer)).structuredContent).toEqual({
      success: true,
    });
    expect((await origin.client.fetchAgent(localWorker.id))?.agent.archivedAt).toBeTruthy();

    // Synthetic provider request only; the fixture never runs shell commands.
    const outside = await request(
      'Create a file named "permission.txt" with the content "fixture"',
    );
    expect((await review(manager, outside)).isError).toBe(true);
    expect(
      (await destination.client.fetchAgent(outside.agentId))?.agent.pendingPermissions,
    ).toHaveLength(1);
    expect((await review(manager, outside, "deny")).structuredContent).toEqual({
      success: true,
    });
    await a.daemon.agentManager.setSessionCoordinationRole(lead.id, "worker", () => true);
    const revoked = await request("NEKO_DELEGATED_REVIEW_FIXTURE");
    await destination.client.patchDaemonConfig({
      projectWorkerDelegation: { [projectId]: false },
    });
    expect((await review(manager, revoked)).isError).toBe(true);
    expect(
      (await destination.client.fetchAgent(revoked.agentId))?.agent.pendingPermissions,
    ).toHaveLength(1);
    await a.daemon.agentManager.setSessionCoordinationRole(lead.id, "lead", () => true);
    expect((await review(manager, revoked)).structuredContent).toEqual({
      success: true,
    });
    expect(
      (await destination.client.fetchAgent(revoked.agentId))?.agent.pendingPermissions,
    ).toHaveLength(0);
  },
);

test(
  "remote finish observation survives a permission checkpoint until resumed completion",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    const finish = Promise.withResolvers<void>();
    cleanup.push(async () => {
      finish.resolve();
    });
    const a = await daemon({
      mcpEnabled: true,
      logger: completionLogger(),
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => {
          if (String(prompt).includes('kind="agent-notification"'))
            parentPrompts.push(String(prompt));
        },
      }),
    });
    const b = await daemon({
      agentClients: createTestAgentClients({
        beforeTurnComplete: () => finish.promise,
      }),
    });
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const directory = await online(origin.paseo);
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Permission parent",
    });
    const mcp = new Client({ name: "permission-parent", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a, parent.id));
    const response = await mcp.callTool({
      name: "create_agent",
      arguments: {
        serverId: directory.hosts[0]!.serverId,
        workspaceId: remoteWorkspace.id,
        provider: "claude/claude-test",
        title: "Permission child",
        initialPrompt: "Run rm -f permission.txt",
        settings: { modeId: "default" },
      },
    });
    expect(response.isError).not.toBe(true);
    const childId = (response.structuredContent as { agentId: string }).agentId;
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain('event="permission-required"');
    expect(parentPrompts[0]).toContain("Use review_remote_permission");
    expect(parentPrompts[0]).toContain("approve or deny from this device");
    const child = (await destination.client.fetchAgent(childId))!.agent;
    expect(child.pendingPermissions).toHaveLength(1);
    await expect
      .poll(
        async () => {
          const timeline = await origin.client.fetchAgentTimeline(parent.id);
          return timeline.entries.some(
            ({ item }) =>
              item.type === "tool_call" &&
              item.agentMessage?.event === "permission-required" &&
              item.agentMessage.sender.serverId === directory.hosts[0]!.serverId &&
              item.agentMessage.sender.id === childId &&
              item.metadata?.permissionRequestId === child.pendingPermissions[0]!.id,
          );
        },
        { timeout: 10000 },
      )
      .toBe(true);

    const misrouted = await mcp.callTool({
      name: "respond_to_permission",
      arguments: {
        serverId: directory.hosts[0]!.serverId,
        agentId: childId,
        requestId: child.pendingPermissions[0]!.id,
        response: { behavior: "allow" },
      },
    });
    expect(misrouted.isError).toBe(true);
    expect(JSON.stringify(misrouted)).toContain("has not delegated remote review");
    expect((await destination.client.fetchAgent(childId))?.agent.pendingPermissions).toHaveLength(
      1,
    );
    expect(pendingEdges(a.paseoHome)).toHaveLength(1);
    const fromOwnerDevice = await origin.paseo.hosts.client(directory.hosts[0]!.serverId!);
    cleanup.push(() => fromOwnerDevice.dispose());
    await fromOwnerDevice.agents.ref(childId).respondToPermission({
      requestId: child.pendingPermissions[0]!.id,
      response: { behavior: "allow" },
    });
    expect(parentPrompts).toHaveLength(1);
    await expect
      .poll(
        async () => ({
          status: (await destination.client.fetchAgent(childId))?.agent.status,
          pending: (await destination.client.fetchAgent(childId))?.agent.pendingPermissions.length,
        }),
        { timeout: 10000 },
      )
      .toEqual({ status: "running", pending: 0 });
    finish.resolve();
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(2);
    expect(parentPrompts[1]).toContain('event="finished"');
    await expect
      // Provider start precedes dispatch acknowledgment and the durable removal commit.
      .poll(async () => pendingEdges(a.paseoHome), {
        timeout: 10000,
        message: "Parent accepted completion; waiting for durable intent removal",
      })
      .toEqual([]);
  },
);

test(
  "disabled remote send rejects unsent finish intent before reconnecting to an idle child",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    const a = await daemon({
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => {
          if (String(prompt).includes('kind="agent-notification"'))
            parentPrompts.push(String(prompt));
        },
      }),
    });
    const b = await daemon({ agentClients: createTestAgentClients() });
    const origin = await api(a);
    const destination = await api(b);
    const saved = await origin.paseo.hosts.add({
      connection: `127.0.0.1:${b.port}`,
    });
    const directory = await online(origin.paseo);
    const serverId = directory.hosts[0]!.serverId!;
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Parent",
    });
    const child = await remoteWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Idle child",
    });
    const mcp = new Client({ name: "offline-parent", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a, parent.id));
    await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
    const response = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: { serverId, agentId: child.id, prompt: "Never sent" },
    });
    expect(response.isError).toBe(true);
    const records = async () => {
      try {
        return pendingEdges(a.paseoHome);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    };
    expect(await records()).toEqual([]);
    await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
    await online(origin.paseo);
    expect((await destination.client.fetchAgent(child.id))?.agent.status).toBe("idle");
    expect(await records()).toEqual([]);
    expect(parentPrompts).toEqual([]);
  },
);

async function subscribedRemoteChild(
  initialPrompt: string,
  b: Awaited<ReturnType<typeof daemon>>,
  connection: string,
) {
  const parentPrompts: string[] = [];
  const a = await daemon({
    mcpEnabled: true,
    logger: completionLogger(),
    agentClients: createTestAgentClients({
      onStartTurn: (prompt) => {
        if (String(prompt).includes('kind="agent-notification"'))
          parentPrompts.push(String(prompt));
      },
    }),
  });
  const origin = await api(a);
  const destination = await api(b);
  const saved = await origin.paseo.hosts.add({ connection, label: "Remote B" });
  const directory = await online(origin.paseo);
  const serverId = directory.hosts[0]!.serverId!;
  const workspace = await origin.paseo.workspaces.create({
    source: { kind: "directory", path: a.workDir },
  });
  const remoteWorkspace = await destination.paseo.workspaces.create({
    source: { kind: "directory", path: b.workDir },
  });
  const parent = await workspace.agents.create({
    config: { provider: "claude/claude-test", modeId: "full-access" },
    title: "Parent",
  });
  const mcp = new Client({ name: "reconnect-parent", version: "1" });
  cleanup.push(() => mcp.close());
  await mcp.connect(mcpTransport(a, parent.id));

  const created = await mcp.callTool({
    name: "create_agent",
    arguments: {
      serverId,
      workspaceId: remoteWorkspace.id,
      provider: "claude/claude-test",
      title: "Remote Child",
      initialPrompt,
      settings: { modeId: "full-access" },
    },
  });
  expect(created.isError).not.toBe(true);
  const childId = (created.structuredContent as { agentId: string }).agentId;

  return {
    parentPrompts,
    a,
    origin,
    destination,
    saved,
    serverId,
    mcp,
    childId,
  };
}

test.each(["removed", "disabled"] as const)(
  "%s remote destination delivers one removal notice or resumes on reconnect",
  { timeout: 30000 },
  async (availability) => {
    const finish = Promise.withResolvers<void>();
    cleanup.push(async () => finish.resolve());
    const b = await daemon({
      agentClients: createTestAgentClients({
        beforeTurnComplete: () => finish.promise,
      }),
    });
    const { parentPrompts, a, origin, destination, saved, serverId, childId } =
      await subscribedRemoteChild("Held work", b, `127.0.0.1:${b.port}`);
    if (availability === "removed") await origin.paseo.hosts.remove(saved.registrationId);
    else await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
    if (availability === "removed") {
      await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(1);
      expect(parentPrompts[0]).toContain("Host " + serverId + " was removed.");
      expect(parentPrompts[0]).toContain("Status of agent " + childId);
      expect(parentPrompts[0]).toContain("is unknown.");
      await expect.poll(() => pendingEdges(a.paseoHome), { timeout: 10000 }).toEqual([]);
      await origin.paseo.hosts.add({ connection: "127.0.0.1:" + b.port });
    } else {
      expect(parentPrompts).toEqual([]);
      expect(pendingEdges(a.paseoHome)).toHaveLength(1);
      await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
    }
    await online(origin.paseo);
    finish.resolve();
    const completed = await destination.client.waitForFinish(childId, 5000);
    expect(completed.final?.status).toBe("idle");
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(1);
    if (availability === "disabled") expect(parentPrompts[0]).toContain('event="finished"');
    await expect.poll(() => pendingEdges(a.paseoHome), { timeout: 10000 }).toEqual([]);
  },
);

test(
  "durable remote subscription recovers after physical link drop once initial turn has settled",
  { timeout: 30000 },
  async () => {
    const b = await daemon({ agentClients: createTestAgentClients() });
    const wire = await hostWire(b);
    const { parentPrompts, a, origin, destination, saved, serverId, mcp, childId } =
      await subscribedRemoteChild("Respond with exactly: TURN_ONE_MARKER", b, wire.connection);
    // Wait for Turn 1 to settle so the initial wait_for_finish RPC has resolved.
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain('event="finished"');
    expect(parentPrompts[0]).toContain("TURN_ONE_MARKER");
    let turn1Token: string | null | undefined;
    let subscriptionId: string | undefined;
    await expect
      .poll(
        async () => {
          const [row] = await readSavedSubscriptions(a.paseoHome);
          subscriptionId = row?.id;
          turn1Token = row?.lastNotifiedTurnId;
          return turn1Token;
        },
        { timeout: 10000 },
      )
      .toBeTruthy();

    // 1. Drop the physical link while the durable subscription is idle, wait for reconnect,
    // and run Turn 2 without re-subscribing.
    const connectionsBeforeDrop = wire.connections();
    wire.drop();
    await expect
      .poll(() => wire.connections(), { timeout: 15000 })
      .toBeGreaterThan(connectionsBeforeDrop);
    await online(origin.paseo);

    const turn2 = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId,
        agentId: childId,
        prompt: "Respond with exactly: TURN_TWO_AFTER_LINK_DROP",
      },
    });
    expect(turn2.isError).not.toBe(true);
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(2);
    expect(parentPrompts[1]).toContain('event="finished"');
    expect(parentPrompts[1]).toContain("TURN_TWO_AFTER_LINK_DROP");
    await expect
      .poll(
        async () => {
          const token = (await readSavedSubscriptions(a.paseoHome)).find(
            (row) => row.id === subscriptionId,
          )?.lastNotifiedTurnId;
          return Boolean(token && token !== turn1Token);
        },
        { timeout: 10000 },
      )
      .toBe(true);

    // 2. Disable the host while Turn 3 starts and finishes completely offline, then re-enable;
    // the reconnected watch must catch up the missed Turn 3 completion via fromInitial.
    await origin.paseo.hosts.update(saved.registrationId, { enabled: false });
    await destination.client.sendMessage(childId, "Respond with exactly: TURN_THREE_DURING_OUTAGE");
    const completedOffline = await destination.client.waitForFinish(childId, 10000);
    expect(completedOffline.final?.status).toBe("idle");
    expect(parentPrompts).toHaveLength(2);

    await origin.paseo.hosts.update(saved.registrationId, { enabled: true });
    await online(origin.paseo);
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(3);
    expect(parentPrompts[2]).toContain('event="finished"');
    expect(parentPrompts[2]).toContain("TURN_THREE_DURING_OUTAGE");

    // 3. Subsequent live turn on the recovered observation session delivers normally.
    const turn4 = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId,
        agentId: childId,
        prompt: "Respond with exactly: TURN_FOUR_LIVE_AFTER_RECONNECT",
      },
    });
    expect(turn4.isError).not.toBe(true);
    await expect.poll(() => parentPrompts, { timeout: 15000 }).toHaveLength(4);
    expect(parentPrompts[3]).toContain('event="finished"');
    expect(parentPrompts[3]).toContain("TURN_FOUR_LIVE_AFTER_RECONNECT");
    expect(await readSavedSubscriptions(a.paseoHome)).toHaveLength(1);
  },
);

test(
  "a 50 MiB timeline crosses a routed host without dropping content or the route",
  { timeout: 30000 },
  async () => {
    const b = await daemon();
    const a = await daemon();
    const destination = await api(b);
    const origin = await api(a);
    const workspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const agent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Large history",
    });
    // Keep each row below the established item budget; exercise transport size across rows.
    const text = "x".repeat(240 * 1024);
    const rowCount = 220;
    for (let index = 0; index < rowCount; index++) {
      await b.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "user_message",
        text,
      });
    }
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
    const remote = await origin.paseo.hosts.client(serverId);
    const response = await remote.agents.ref(agent.id).timeline.refetch({ limit: 0 });
    const messages = response.entries.flatMap((row) =>
      row.item.type === "user_message" ? [row.item.text] : [],
    );
    expect(messages).toHaveLength(rowCount);
    expect(messages.every((message) => message === text)).toBe(true);
    expect(
      messages.reduce((bytes, message) => bytes + Buffer.byteLength(message), 0),
    ).toBeGreaterThan(50 * 1024 * 1024);
    expect((await remote.workspaces.list()).entries).toHaveLength(1);
    await remote.dispose();
  },
);

test("a host channel waits for its downstream consumer without blocking sibling requests", async () => {
  const b = await daemon();
  const destination = await api(b);
  const workspace = await destination.paseo.workspaces.create({
    source: { kind: "directory", path: b.workDir },
  });
  const agent = await workspace.agents.create({
    config: { provider: "claude/claude-test", modeId: "full-access" },
    title: "Flow-controlled history",
  });
  const text = "x".repeat(240 * 1024);
  for (let index = 0; index < 50; index++)
    await b.daemon.agentManager.appendTimelineItem(agent.id, {
      type: "user_message",
      text,
    });

  const channel = createHostChannelTransport(
    destination.client,
    b.daemon.getServerId()!,
    "held-consumer",
    null,
    true,
  )({ url: "ws://host-link/ws" });
  const received = Promise.withResolvers<void>();
  const forward = Promise.withResolvers<void>();
  let binaryFrames = 0;
  channel.onMessage((_data, binary) => {
    if (!binary) return;
    binaryFrames++;
    received.resolve();
    return forward.promise;
  });
  const consumer = new DaemonClient({
    url: "ws://host-link/ws",
    clientId: "held-consumer",
    reconnect: { enabled: false },
    transportFactory: () => channel,
  });
  const remote = createPaseoApi(consumer);
  cleanup.push(async () => {
    forward.resolve();
    await remote.dispose();
    await consumer.close();
  });
  await consumer.connect();
  const history = remote.agents.ref(agent.id).timeline.refetch({ limit: 0 });
  void history.catch(() => {}); // Cleanup can close the request after an earlier assertion fails.
  await received.promise;
  // A round trip on the same physical link must progress while this channel is held.
  await destination.client.ping();
  expect(binaryFrames).toBe(1);
  forward.resolve();
  const response = await history;
  const messages = response.entries.flatMap((row) =>
    row.item.type === "user_message" ? [row.item.text] : [],
  );
  expect(messages).toHaveLength(50);
  expect(messages.every((message) => message === text)).toBe(true);
  await consumer.ping();
});

test("small host-channel responses fill the window before earlier forwarding completes", async () => {
  const b = await daemon();
  const destination = await api(b);
  const channel = createHostChannelTransport(
    destination.client,
    b.daemon.getServerId()!,
    "concurrent-consumer",
    null,
    true,
  )({ url: "ws://host-link/ws" });
  const first = Promise.withResolvers<void>();
  const forward = Promise.withResolvers<void>();
  let responses = 0;
  channel.onMessage((data, binary) => {
    if (binary || JSON.parse(String(data)).message?.type !== "pong") return;
    responses++;
    first.resolve();
    return forward.promise;
  });
  const consumer = new DaemonClient({
    url: "ws://host-link/ws",
    clientId: "concurrent-consumer",
    reconnect: { enabled: false },
    transportFactory: () => channel,
  });
  cleanup.push(async () => {
    forward.resolve();
    await consumer.close();
  });
  await consumer.connect();
  const requests = Promise.all(Array.from({ length: 10 }, () => consumer.ping()));
  void requests.catch(() => {});
  await first.promise;
  await destination.client.ping();
  await destination.client.ping();
  expect(responses).toBe(10);
  forward.resolve();
  await requests;
});

test("legacy host links receive no acknowledgment messages", async () => {
  const b = await daemon();
  const wire = await hostWire(b, { legacyFlowControl: true });
  const origin = createHostClient(wire.connection, {
    clientId: "legacy-flow-origin",
    reconnect: { enabled: false },
  });
  cleanup.push(() => origin.close());
  await origin.connect();
  const consumer = new DaemonClient({
    url: "ws://host-link/ws",
    clientId: "legacy-flow-consumer",
    reconnect: { enabled: false },
    transportFactory: createHostChannelTransport(
      origin,
      b.daemon.getServerId()!,
      "legacy",
      null,
      true,
    ),
  });
  cleanup.push(() => consumer.close());
  await consumer.connect();
  await consumer.ping();
  await origin.ping();
  const operations = wire.frames
    .filter((frame) => !frame.binary && frame.direction === "toB")
    .map((frame) => JSON.parse(frame.bytes.toString()).message?.type);
  expect(operations).toContain("hosts.link.open.request");
  expect(operations).not.toContain("hosts.link.ack.request");
});

test("mixed asynchronous and synchronous receiver failures close only their host channel", async () => {
  const b = await daemon();
  const destination = await api(b);
  const channel = createHostChannelTransport(
    destination.client,
    b.daemon.getServerId()!,
    "failing-consumer",
    null,
    true,
  )({ url: "ws://host-link/ws" });
  const failed = Promise.withResolvers<unknown>();
  channel.onError(failed.resolve);
  channel.onMessage(async () => {
    throw new Error("asynchronous receiver failure");
  });
  channel.onMessage(() => {
    throw new Error("synchronous receiver failure");
  });
  const consumer = new DaemonClient({
    url: "ws://host-link/ws",
    clientId: "failing-consumer",
    reconnect: { enabled: false },
    transportFactory: () => channel,
  });
  cleanup.push(() => consumer.close());
  const connecting = consumer.connect().catch((error: unknown) => error);
  expect(await failed.promise).toBeInstanceOf(Error);
  await connecting;
  expect(consumer.isConnected).toBe(false);
  await destination.client.ping();
});

test("a pre-write host budget rejection leaves sibling routes connected", async () => {
  const { HostTransportBudget } = await import("@getpaseo/client/node");
  const b = await daemon();
  const origin = createHostClient(
    `127.0.0.1:${b.port}`,
    { clientId: "budget-origin", reconnect: { enabled: false } },
    new HostTransportBudget(1024 * 1024),
  );
  cleanup.push(() => origin.close());
  await origin.connect();
  const serverId = origin.getLastServerInfoMessage()!.serverId;
  const routeIds = [
    await origin.openHostLink("budget-first"),
    await origin.openHostLink("budget-sibling"),
  ];
  const peers = routeIds.map(
    (id, index) =>
      new DaemonClient({
        url: "ws://host-link/ws",
        clientId: `budget-child-${index}`,
        reconnect: { enabled: false },
        transportFactory: createHostChannelTransport(origin, serverId, `budget-${index}`, id),
      }),
  );
  for (const peer of peers) {
    cleanup.push(() => peer.close());
    await peer.connect();
  }
  await expect(async () =>
    origin.sendHostFrame(routeIds[0]!, new Uint8Array(randomBytes(2 * 1024 * 1024))),
  ).rejects.toMatchObject({ code: "resource_limit" });
  await peers[1]!.ping({ timeoutMs: 2000 });
  expect([origin.isConnected, ...peers.map((peer) => peer.isConnected)]).toEqual([
    true,
    true,
    true,
  ]);
}, 30000);

test.each([false, true])(
  "remote prompt to a closed agent (archived=%s) reports its new turn instead of stale closure",
  { timeout: 30000 },
  async (archived) => {
    const parentPrompts: string[] = [];
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const a = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => parentPrompts.push(String(prompt)),
      }),
    });
    const b = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: () => started.resolve(),
        beforeTurnComplete: () => finish.promise,
      }),
    });
    cleanup.push(async () => finish.resolve());
    const origin = await api(a);
    const destination = await api(b);
    await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
    const remoteId = (await online(origin.paseo)).hosts[0]!.serverId!;
    const workspace = await origin.paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Closed target caller",
    });
    const child = await remoteWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "Closed target",
    });
    if (archived) await child.archive();
    else await b.daemon.agentManager.closeAgent(child.id);
    expect((await destination.client.fetchAgent(child.id))?.agent.status).toBe("closed");
    const mcp = new Client({ name: "closed-target-caller", version: "1" });
    await mcp.connect(mcpTransport(a, parent.id));
    cleanup.push(() => mcp.close());
    const result = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId: remoteId,
        agentId: child.id,
        prompt: "Finish the new task",
      },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      deliveryStatus: "queued",
      status: "closed",
    });
    await started.promise;
    expect(parentPrompts).toEqual([]);
    finish.resolve();
    await expect.poll(() => parentPrompts, { timeout: 10000 }).toHaveLength(1);
    expect(parentPrompts[0]).toContain('event="finished"');
    expect(parentPrompts[0]).not.toContain('event="closed"');
    expect((await destination.client.fetchAgent(child.id))?.agent).toMatchObject({
      status: "idle",
      archivedAt: null,
    });
    await expect.poll(async () => pendingEdges(a.paseoHome), { timeout: 10000 }).toEqual([]);
  },
);

/** A routed tunnel channel through an origin daemon, observed the way the desktop proxy uses it. */
async function openRoutedTunnel(
  origin: DaemonClient,
  serverId: string,
  ticket: string,
  options: { link?: boolean } = {},
) {
  const transport = createHostChannelTransport(
    origin,
    serverId,
    crypto.randomUUID(),
    null,
    options.link ?? false,
  )({ url: "ws://host-route/ws" });
  const texts: unknown[] = [];
  const frames: DecodedNetworkTunnelFrame[] = [];
  const closed = Promise.withResolvers<void>();
  transport.onClose(() => closed.resolve());
  transport.onMessage((data, binary) => {
    if (binary) frames.push(decodeNetworkTunnelFrame(data as Uint8Array));
    else texts.push(JSON.parse(String(data)));
  });
  cleanup.push(async () => transport.close());
  await new Promise<void>((resolve, reject) => {
    transport.onOpen(resolve);
    transport.onError(reject);
  });
  transport.send(JSON.stringify({ type: "tunnel_hello", ticket }));
  await expect.poll(() => texts.length, { timeout: 10000 }).toBeGreaterThan(0);
  return {
    handshake: texts[0],
    texts,
    frames,
    closed: closed.promise,
    send: (frame: NetworkTunnelFrame) => transport.send(encodeNetworkTunnelFrame(frame)),
    async collect(streamId: number): Promise<string> {
      await expect
        .poll(
          () =>
            frames.some(
              (frame) =>
                (frame.type === "half_close" || frame.type === "close") &&
                frame.streamId === streamId,
            ),
          { timeout: 10000 },
        )
        .toBe(true);
      return Buffer.concat(
        frames.flatMap((frame) =>
          frame.type === "data" && frame.streamId === streamId ? [Buffer.from(frame.data)] : [],
        ),
      ).toString("utf8");
    },
  };
}

async function routedTicket(origin: DaemonClient, serverId: string): Promise<string> {
  const routed = new DaemonClient({
    url: "ws://host-route/ws",
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
    transportFactory: createHostChannelTransport(origin, serverId, crypto.randomUUID(), null),
  });
  cleanup.push(() => routed.close());
  await routed.connect();
  expect(routed.getLastServerInfoMessage()?.features?.routedNetworkTunnel).toBe(true);
  return (await routed.createNetworkTunnelTicket()).ticket;
}

async function localTcpTarget(respond: (socket: Socket) => void) {
  const closedSockets: number[] = [];
  let accepted = 0;
  const server = createTcpServer((socket) => {
    accepted++;
    socket.on("close", () => closedSockets.push(accepted));
    respond(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return {
    port: (server.address() as AddressInfo).port,
    accepted: () => accepted,
    closed: () => closedSockets.length,
  };
}

test("a routed tunnel_hello through A reaches B's network tunnel and returns a full HTTP response", async () => {
  const body = "hello from B through A";
  const http = await localTcpTarget((socket) => {
    socket.once("data", () =>
      socket.end(
        `HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`,
      ),
    );
  });
  const b = await daemon();
  const a = await daemon();
  const origin = await api(a);
  expect(origin.client.getLastServerInfoMessage()?.features?.routedNetworkTunnel).toBe(true);
  await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;

  const ticket = await routedTicket(origin.client, serverId);
  const tunnel = await openRoutedTunnel(origin.client, serverId, ticket);
  expect(tunnel.handshake).toMatchObject({ type: "tunnel_ready" });

  tunnel.send({
    type: "open",
    streamId: 1,
    host: "127.0.0.1",
    port: http.port,
  });
  await expect
    .poll(() => tunnel.frames.some((frame) => frame.type === "opened" && frame.streamId === 1), {
      timeout: 10000,
    })
    .toBe(true);
  tunnel.send({
    type: "data",
    streamId: 1,
    data: new TextEncoder().encode("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n"),
  });
  const response = await tunnel.collect(1);
  expect(response).toContain("HTTP/1.1 200 OK");
  expect(response.endsWith(body)).toBe(true);
  expect(tunnel.texts).toHaveLength(1);
});

test("a routed tunnel_hello is unauthorized when the physical link lacks workspace.write, even with a valid ticket", async () => {
  const b = await daemon();
  const owner = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
  });
  cleanup.push(() => owner.close());
  await owner.connect();
  const serverId = owner.getLastServerInfoMessage()!.serverId;
  const { ticket } = await owner.createNetworkTunnelTicket();
  const link = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: crypto.randomUUID(),
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  cleanup.push(() => link.close());
  await link.connect();

  const tunnel = await openRoutedTunnel(link, serverId, ticket, { link: true });
  expect(tunnel.handshake).toMatchObject({
    type: "tunnel_error",
    code: "unauthorized",
  });
  await tunnel.closed;
  expect(link.isConnected).toBe(true);
});

test("an invalid routed tunnel ticket closes only its channel and leaves sibling routes and the link connected", async () => {
  const b = await daemon();
  const wire = await hostWire(b);
  const a = await daemon();
  const origin = await api(a);
  await origin.paseo.hosts.add({ connection: wire.connection });
  const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;
  const sibling = await origin.paseo.hosts.client(serverId);
  expect((await sibling.workspaces.list()).entries).toEqual([]);

  const tunnel = await openRoutedTunnel(origin.client, serverId, "not-a-valid-ticket");
  expect(tunnel.handshake).toMatchObject({
    type: "tunnel_error",
    code: "invalid_ticket",
  });
  await tunnel.closed;

  expect((await sibling.workspaces.list()).entries).toEqual([]);
  expect(wire.connections()).toBe(1);
  expect(wire.active()).toBe(1);
  expect((await origin.paseo.hosts.list()).hosts[0]?.status).toBe("online");
  await sibling.dispose();
});

test("dropping the physical A to B link tears down B's active routed tunnel session", async () => {
  const target = await localTcpTarget(() => {});
  const b = await daemon();
  const wire = await hostWire(b);
  const a = await daemon();
  const origin = await api(a);
  await origin.paseo.hosts.add({ connection: wire.connection });
  const serverId = (await online(origin.paseo)).hosts[0]!.serverId!;

  const ticket = await routedTicket(origin.client, serverId);
  const tunnel = await openRoutedTunnel(origin.client, serverId, ticket);
  expect(tunnel.handshake).toMatchObject({ type: "tunnel_ready" });
  tunnel.send({
    type: "open",
    streamId: 1,
    host: "127.0.0.1",
    port: target.port,
  });
  await expect
    .poll(() => tunnel.frames.some((frame) => frame.type === "opened" && frame.streamId === 1), {
      timeout: 10000,
    })
    .toBe(true);
  expect(target.accepted()).toBe(1);
  expect(target.closed()).toBe(0);

  wire.drop();
  await expect.poll(() => target.closed(), { timeout: 10000 }).toBe(1);
  await tunnel.closed;
});

test("routed browser uses the destination loopback without replacing the agent RPC channel", async () => {
  const target = createServer((_req, res) => res.end("fixture from destination"));
  await new Promise<void>((resolve, reject) => {
    target.once("error", reject);
    target.listen(0, "127.0.0.1", resolve);
  });
  cleanup.push(async () => {
    target.closeAllConnections();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  });
  const address = target.address();
  if (address === null || typeof address === "string") throw new Error("No fixture port");
  const a = await daemon();
  const b = await daemon();
  const origin = await api(a);
  await origin.paseo.hosts.add({ connection: `127.0.0.1:${b.port}` });
  const remoteId = (await online(origin.paseo)).hosts[0]!.serverId!;
  const destination = createHostClient(`127.0.0.1:${b.port}`, {
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
    transportFactory: createHostChannelTransport(
      origin.client,
      remoteId,
      crypto.randomUUID(),
      null,
    ),
  });
  cleanup.push(() => destination.close());
  await destination.connect();
  const tunnel = await openRoutedNetworkTunnel({
    origin: origin.client,
    destination,
    targetServerId: remoteId,
  });
  cleanup.push(async () => tunnel.close());
  const frames: ReturnType<typeof decodeNetworkTunnelFrame>[] = [];
  const chunks: Buffer[] = [];
  tunnel.onBinary((data) => {
    const frame = decodeNetworkTunnelFrame(data);
    frames.push(frame);
    if (frame.type === "data" && frame.streamId === 1) chunks.push(Buffer.from(frame.data));
  });
  const send = (frame: Parameters<typeof encodeNetworkTunnelFrame>[0]) =>
    tunnel.send(encodeNetworkTunnelFrame(frame));
  await send({
    type: "open",
    streamId: 1,
    host: "127.0.0.1",
    port: address.port,
  });
  await expect
    .poll(() => frames.some((f) => f.type === "opened" && f.streamId === 1), {
      timeout: 10000,
    })
    .toBe(true);
  await send({
    type: "data",
    streamId: 1,
    data: Buffer.from("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"),
  });
  await expect
    .poll(() => Buffer.concat(chunks).toString(), { timeout: 10000 })
    .toContain("fixture from destination");
  await send({ type: "open", streamId: 3, host: "192.0.2.1", port: 80 });
  await expect
    .poll(() => frames.find((f) => f.type === "close" && f.streamId === 3), {
      timeout: 10000,
    })
    .toMatchObject({
      message: "Routed browser tunnels only allow loopback destinations",
    });
  expect((await createPaseoApi(destination).hosts.list()).self.serverId).toBe(remoteId);
  const closed = new Promise<void>((resolve) => tunnel.onClose(() => resolve()));
  await origin.client.close();
  await closed;
  await expect(
    send({ type: "open", streamId: 5, host: "127.0.0.1", port: address.port }),
  ).rejects.toThrow("closed");
});

test(
  "remote agent tools accept unique 7-char shortId prefixes and deliver finish notifications (#8556)",
  { timeout: 30000 },
  async () => {
    const parentPrompts: string[] = [];
    const a = await daemon({
      agentClients: createTestAgentClients({
        onStartTurn: (prompt, config) => {
          if (config.title === "ShortId remote parent") parentPrompts.push(JSON.stringify(prompt));
        },
      }),
    });
    const b = await daemon();
    const { paseo } = await api(a);
    await paseo.hosts.add({
      connection: `127.0.0.1:${b.port}`,
      label: "ShortId B",
    });
    const serverId = (await online(paseo)).hosts[0]!.serverId!;
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path: a.workDir },
    });
    const parent = await workspace.agents.create({
      config: { provider: "claude/claude-test" },
      title: "ShortId remote parent",
    });
    const destination = await api(b);
    const remoteWorkspace = await destination.paseo.workspaces.create({
      source: { kind: "directory", path: b.workDir },
    });
    const child = await remoteWorkspace.agents.create({
      config: { provider: "claude/claude-test", modeId: "full-access" },
      title: "ShortId remote child",
    });
    const shortId = child.id.slice(0, 7);

    const mcp = new Client({ name: "remote-shortid-caller", version: "1" });
    cleanup.push(() => mcp.close());
    await mcp.connect(mcpTransport(a, parent.id));

    const status = await mcp.callTool({
      name: "get_agent_status",
      arguments: { serverId, agentId: shortId },
    });
    expect(status.isError, JSON.stringify(status)).not.toBe(true);
    expect(status.structuredContent).toMatchObject({
      serverId,
      snapshot: { id: child.id, title: "ShortId remote child" },
    });

    const prompted = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        serverId,
        agentId: shortId,
        prompt: "REMOTE_SHORTID_MARKER",
      },
    });
    expect(prompted.isError, JSON.stringify(prompted)).not.toBe(true);
    await destination.client.waitForFinish(child.id, 10000);

    const activity = await mcp.callTool({
      name: "get_agent_activity",
      arguments: { serverId, agentId: shortId },
    });
    expect(activity.isError, JSON.stringify(activity)).not.toBe(true);
    expect(activity.structuredContent).toMatchObject({
      serverId,
      agentId: child.id,
      content: expect.stringContaining("REMOTE_SHORTID_MARKER"),
    });

    await expect
      .poll(() => parentPrompts.join("\n"), { timeout: 10000 })
      .toContain(`Agent ${child.id}`);
    expect(parentPrompts.join("\n")).toContain(`Server: ${serverId}`);
  },
);
