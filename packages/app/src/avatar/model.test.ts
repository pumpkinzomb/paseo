import { avatarActivity, AVATAR_ACTIVITY_LIMIT } from "./activity";
import type { StreamItem } from "@/types/stream";
import { createAvatarPresenceLease } from "./presence-lease";
import { loadAvatarLineage } from "./lineage";
import { avatarConversationOptions, preferredAvatarConversation } from "./selection";
import { createDefaultLayout, createTabInLayout } from "@/stores/workspace-layout-actions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAvatarExpressionDelivery } from "@/runtime/avatar-expression-delivery";
import { createAvatarExpressionReceiver } from "./expression-receiver";
import type {
  AvatarPresenceInput,
  AvatarExpressionCue,
} from "@getpaseo/protocol/avatar-expression";
import {
  avatarOwnerKey,
  resolveAvatarConversationScope,
  createAvatarBindingGate,
  resolveAvatarPhase,
  resolveAvatarScope,
  type AvatarAgent,
} from "./model";
const agent = (id: string, patch: Partial<AvatarAgent> = {}): AvatarAgent => ({
  id,
  serverId: "host",
  workspaceId: "workspace",
  parent: null,
  status: "idle",
  turnOpen: false,
  pendingPermissionCount: 0,
  permissionAttention: false,
  ...patch,
});
const resolve = (agents: AvatarAgent[], agentId = "a", workspaceId = "workspace") =>
  resolveAvatarScope({
    serverId: "host",
    workspaceId,
    agentId,
    getAgent: (id) => agents.find((a) => a.id === id),
  });
describe("per-lead avatar ownership", () => {
  it("isolates two top-level agents in the same workspace", () => {
    const a = resolve([agent("a"), agent("b")]).scope!,
      b = resolve([agent("a"), agent("b")], "b").scope!;
    expect(a.ownerKey).not.toBe(b.ownerKey);
    expect(avatarOwnerKey("foreign", "a")).not.toBe(a.ownerKey);
  });
  it("follows authoritative same-host parents across managed task workspaces", () => {
    const result = resolve([
      agent("a", { parent: { serverId: "host", agentId: "lead" } }),
      agent("lead", { workspaceId: "source" }),
    ]);
    expect(result.scope?.leadAgentId).toBe("lead");
    expect(result.scope?.workspaceId).toBe("workspace");
  });
  it("rejects foreign targets, foreign hosts, missing ancestry and cycles", () => {
    expect(resolve([agent("a", { workspaceId: "elsewhere" })]).reason).toBe("foreign");
    expect(resolve([agent("a", { parent: { serverId: "remote", agentId: "lead" } })]).reason).toBe(
      "foreign",
    );
    expect(resolve([agent("a", { parent: { serverId: "host", agentId: "missing" } })]).reason).toBe(
      "missing",
    );
    expect(resolve([agent("a", { parent: { serverId: "host", agentId: "a" } })]).reason).toBe(
      "cycle",
    );
  });
  it("invalidates delayed callbacks on switch, release and same-owner child switch", () => {
    const gate = createAvatarBindingGate(),
      a = resolve([agent("a")]).scope!,
      b = resolve([agent("b")], "b").scope!;
    const old = gate.bind(a);
    expect(gate.accepts(old)).toBe(true);
    gate.bind(b);
    expect(gate.accepts(old)).toBe(false);
    const current = gate.bind(a);
    gate.bind({ ...a, agentId: "child" });
    expect(gate.accepts(current)).toBe(false);
    const last = gate.bind(a);
    gate.release();
    expect(gate.accepts(last)).toBe(false);
  });
});
describe("real agent phase bridge", () => {
  const scope = resolve([agent("a")]).scope!;
  const voice = { activeServerId: "host", activeAgentId: "a", isVoiceMode: true, phase: "playing" };
  const phase = (
    patch: Partial<AvatarAgent> = {},
    v: typeof voice | null = null,
    connected = true,
  ) => resolveAvatarPhase({ scope, agent: agent("a", patch), connected, voice: v });
  it("does not turn running into pretend speech", () => {
    expect(phase({ status: "running" })).toBe("working");
    expect(phase({ turnOpen: true })).toBe("working");
  });
  it("gates assistant output by exact host and observed agent", () => {
    expect(phase({}, voice)).toBe("speaking");
    expect(phase({}, { ...voice, activeAgentId: "b" })).toBe("idle");
    expect(phase({}, { ...voice, activeServerId: "remote" })).toBe("idle");
    expect(phase({}, { ...voice, phase: "listening" })).toBe("listening");
  });
  it("clears speaking on disconnect, resumable closed target and permission", () => {
    expect(phase({}, voice, false)).toBe("disconnected");
    expect(phase({ status: "closed", turnOpen: true }, voice)).toBe("idle");
    expect(phase({ pendingPermissionCount: 1 }, voice)).toBe("permission");
    expect(phase({ status: "error" }, voice)).toBe("error");
    expect(resolveAvatarPhase({ scope, agent: undefined, voice, connected: true })).toBe(
      "unavailable",
    );
  });
  it("reads current liveness, not replayed timeline text or model/provider identity", () => {
    expect(phase()).toBe("idle");
    expect(phase({ status: "initializing" })).toBe("starting");
    expect(phase({ permissionAttention: true })).toBe("permission");
  });
});

describe("avatar conversation selection", () => {
  it("keeps closed resumable identities but excludes unrelated, archived and background records", () => {
    expect(
      avatarConversationOptions({
        serverId: "host",
        workspaceId: "workspace",
        validatedLogicalAnchor: false,
        agents: [
          agent("closed", { status: "closed" }),
          agent("foreign", { serverId: "other" }),
          agent("task", { workspaceId: "other-workspace" }),
          agent("archived", { archivedAt: new Date(0) }),
          agent("hidden", { background: true }),
        ],
      }).map((option) => option.value),
    ).toEqual(["closed"]);
  });
  it("admits an observed archived anchor only after authoritative logical validation", () => {
    const input = {
      serverId: "host",
      workspaceId: "workspace",
      agents: [],
      observed: agent("anchor", { logicalAssistant: true, archivedAt: new Date(0) }),
      validatedLogicalAnchor: false,
    };
    expect(avatarConversationOptions(input)).toEqual([]);
    expect(avatarConversationOptions({ ...input, validatedLogicalAnchor: true })[0].value).toBe(
      "anchor",
    );
    expect(
      avatarConversationOptions({
        ...input,
        workspaceId: "unrelated",
        validatedLogicalAnchor: true,
      }),
    ).toEqual([]);
    expect(
      avatarConversationOptions({ ...input, serverId: "remote", validatedLogicalAnchor: true }),
    ).toEqual([]);
  });
  it("defaults from an existing workspace conversation pane, never another workspace layout", () => {
    const layout = createTabInLayout({
      layout: createDefaultLayout(),
      target: { kind: "agent", agentId: "current" },
      now: 0,
      placement: { mode: "focused" },
      explorerSidebarPaneId: null,
      createTabId: () => "tab",
    })!.layout;
    expect(preferredAvatarConversation(layout)).toBe("current");
    expect(preferredAvatarConversation(undefined)).toBeNull();
  });
  it("uses focused split conversations, ignores hidden tabs and preserves ambiguity when a terminal is focused", () => {
    const pane = (id: string, target: import("@/workspace-tabs/model").WorkspaceTabTarget) => {
      const layout = createTabInLayout({
        layout: createDefaultLayout(),
        target,
        now: 0,
        placement: { mode: "focused" },
        explorerSidebarPaneId: null,
        createTabId: () => id,
      })!.layout;
      if (layout.root.kind !== "pane") throw new Error("Expected single pane");
      return { ...layout.root, pane: { ...layout.root.pane, id } };
    };
    const a = pane("a", { kind: "agent", agentId: "a" });
    const b = pane("b", { kind: "agent", agentId: "b" });
    const terminal = pane("terminal", { kind: "terminal", terminalId: "t" });
    const layout: import("@/stores/workspace-layout-actions").WorkspaceLayout = {
      root: {
        kind: "group",
        group: {
          id: "split",
          direction: "horizontal",
          sizes: [1, 1, 1],
          children: [a, b, terminal],
        },
      },
      focusedPaneId: "b",
    };
    expect(preferredAvatarConversation(layout)).toBe("b");
    layout.focusedPaneId = "a";
    expect(preferredAvatarConversation(layout)).toBe("a");
    layout.focusedPaneId = "terminal";
    expect(preferredAvatarConversation(layout)).toBeNull();
    b.pane.hidden = true;
    expect(preferredAvatarConversation(layout)).toBe("a");
    a.pane.focusedTabId = null;
    expect(preferredAvatarConversation(layout)).toBeNull();
  });
});

describe("logical assistant model/provider replacements", () => {
  const old = agent("old"),
    next = agent("next", { workspaceId: "next-workspace" });
  const all = [old, next];
  const original = resolve(all, "old").scope!;
  const getAgent = (id: string) => all.find((a) => a.id === id);
  const conversation = {
    activeAgentId: "next",
    activeWorkspaceId: "next-workspace",
    segments: [
      { agentId: "old", workspaceId: "workspace" },
      { agentId: "next", workspaceId: "next-workspace" },
    ],
  };
  it("retains the anchor face while observing the authoritative current segment", () => {
    const scope = resolveAvatarConversationScope(original, conversation, getAgent)!;
    expect(scope.ownerKey).toBe(original.ownerKey);
    expect(scope.agentId).toBe("next");
    expect(scope.workspaceId).toBe("next-workspace");
  });
  it("never accepts unrelated, missing, foreign or inconsistent segments", () => {
    expect(
      resolveAvatarConversationScope(
        original,
        { ...conversation, segments: [conversation.segments[1]] },
        getAgent,
      ),
    ).toBeNull();
    expect(
      resolveAvatarConversationScope(
        original,
        { ...conversation, activeWorkspaceId: "foreign" },
        getAgent,
      ),
    ).toBeNull();
    expect(
      resolveAvatarConversationScope(original, conversation, (id) =>
        id === "next" ? { ...next, serverId: "foreign" } : old,
      ),
    ).toBeNull();
  });
});

it("keeps a managed child observed while sharing only its lead's stable face anchor", () => {
  const agents = [
    agent("child", { parent: { serverId: "host", agentId: "next" } }),
    agent("next", { workspaceId: "next-workspace" }),
    agent("anchor", { workspaceId: "anchor-workspace" }),
  ];
  const scope = resolve(agents, "child").scope!;
  const byId = new Map(agents.map((value) => [value.id, value]));
  const result = resolveAvatarConversationScope(
    scope,
    {
      activeAgentId: "next",
      activeWorkspaceId: "next-workspace",
      segments: [
        { agentId: "anchor", workspaceId: "anchor-workspace" },
        { agentId: "next", workspaceId: "next-workspace" },
      ],
    },
    (id) => byId.get(id),
  );
  expect(result?.ownerKey).toBe(avatarOwnerKey("host", "anchor"));
  expect(result?.agentId).toBe("child");
  expect(result?.workspaceId).toBe("workspace");
});

// Lookup snapshots establish ancestry only; live phase tests above require the current directory row.
describe("missing archived lineage metadata", () => {
  it("loads only missing records and allows same-host cross-workspace ancestors", async () => {
    const selected = agent("child", { parent: { serverId: "host", agentId: "lead" } });
    const requested: string[] = [];
    const records = await loadAvatarLineage({
      serverId: "host",
      workspaceId: "workspace",
      agentId: "child",
      getAgent: (id) => (id === "child" ? selected : undefined),
      fetchAgent: async (id) => {
        requested.push(id);
        return agent(id, { workspaceId: "other-workspace" });
      },
    });
    expect(requested).toEqual(["lead"]);
    expect(
      resolveAvatarScope({
        serverId: "host",
        workspaceId: "workspace",
        agentId: "child",
        getAgent: (id) => records.find((record) => record.id === id),
      }).scope?.leadAgentId,
    ).toBe("lead");
  });
  it("stops before traversing a foreign target or foreign-host parent", async () => {
    const requests: string[] = [];
    const fetchAgent = async (id: string) => {
      requests.push(id);
      return agent(id, { workspaceId: "foreign", parent: { serverId: "host", agentId: "never" } });
    };
    expect(
      await loadAvatarLineage({
        serverId: "host",
        workspaceId: "workspace",
        agentId: "a",
        getAgent: () => undefined,
        fetchAgent,
      }),
    ).toEqual([]);
    expect(requests).toEqual(["a"]);
    const records = await loadAvatarLineage({
      serverId: "host",
      workspaceId: "workspace",
      agentId: "a",
      getAgent: () => agent("a", { parent: { serverId: "remote", agentId: "never" } }),
      fetchAgent,
    });
    expect(records).toHaveLength(1);
    expect(requests).toEqual(["a"]);
  });
});

describe("live expression receipt and lifetime", () => {
  afterEach(() => vi.useRealTimers());
  const cue = (sequence = 1): AvatarExpressionCue => {
    const now = Date.now();
    return {
      generation: "a24b654b-1d97-4a25-99bb-2a6edf600000",
      sequence,
      turnId: "turn",
      expression: "smile",
      strength: 0.75,
      durationMs: 2000,
      issuedAt: now,
      expiresAt: now + 2000,
    };
  };
  it("does not replay snapshots, duplicates, expired cues or foreign identities/generations", () => {
    const delivery = createAvatarExpressionDelivery(),
      receive = vi.fn(),
      a = cue();
    delivery.publish("host", "a", a, 2);
    const unsubscribe = delivery.subscribe("host", "a", receive);
    expect(receive).not.toHaveBeenCalled();
    delivery.publish("host", "a", a, 2);
    delivery.publish("host", "b", cue(2), 2);
    delivery.publish("remote", "a", cue(2), 2);
    delivery.publish("host", "a", cue(2), 1);
    delivery.publish("host", "a", { ...cue(2), issuedAt: 1, expiresAt: 2001 }, 2);
    expect(receive).not.toHaveBeenCalled();
    delivery.publish("host", "a", cue(3), 2);
    expect(receive).toHaveBeenCalledTimes(1);
    // A connection generation change cannot replay an already consumed server cue.
    delivery.publish("host", "a", cue(3), 3);
    expect(receive).toHaveBeenCalledTimes(1);
    delivery.publish(
      "host",
      "a",
      { ...cue(1), generation: "a24b654b-1d97-4a25-99bb-2a6edf600001" },
      3,
    );
    expect(receive).toHaveBeenCalledTimes(2);
    delivery.publish("host", "a", cue(999), 3);
    expect(receive).toHaveBeenCalledTimes(2);
    unsubscribe();
    delivery.publish("host", "a", cue(4), 3);
    expect(receive).toHaveBeenCalledTimes(2);
  });
  it("interrupts continuously without a neutral pulse, expires once and cancels hidden/disposed views", () => {
    vi.useFakeTimers();
    const apply = vi.fn(),
      clear = vi.fn(),
      receiver = createAvatarExpressionReceiver(2, apply, clear);
    receiver.setEnabled(true);
    receiver.receive({ cue: cue(), remainingMs: 2000, clientGeneration: 2 });
    vi.advanceTimersByTime(500);
    receiver.receive({ cue: cue(2), remainingMs: 2000, clientGeneration: 2 });
    expect(clear).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1600);
    expect(clear).not.toHaveBeenCalled();
    vi.advanceTimersByTime(401);
    expect(clear).toHaveBeenLastCalledWith(false);
    receiver.receive({ cue: cue(3), remainingMs: 1000, clientGeneration: 1 });
    expect(apply).toHaveBeenCalledTimes(2);
    receiver.setEnabled(false);
    receiver.receive({ cue: cue(4), remainingMs: 1000, clientGeneration: 2 });
    receiver.dispose();
    vi.advanceTimersByTime(10000);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(clear).toHaveBeenLastCalledWith(true);
  });
});

describe("avatar presence lease controller", () => {
  afterEach(() => vi.useRealTimers());
  it("shares one fresh deliberate acquisition after failure without timed retries or replay", async () => {
    vi.useFakeTimers();
    let fail!: (error: Error) => void;
    let accept!: (expires: number) => void;
    const initial = new Promise<number>((_resolve, reject) => {
      fail = reject;
    });
    const fresh = new Promise<number>((acceptExpiry) => {
      accept = acceptExpiry;
    });
    let count = 0;
    const send = vi.fn((input: AvatarPresenceInput) => {
      if (!input.active) return Promise.resolve(null);
      count++;
      return count === 1 ? initial : fresh;
    });
    const lease = createAvatarPresenceLease(
      { agentId: "a", leadAgentId: "a", workspaceId: "w" },
      "lease",
      send,
    );
    try {
      lease.setEnabled(true);
      const old = lease.readyForInput();
      const failed = expect(old).rejects.toThrow("transient");
      fail(new Error("transient"));
      await failed;
      await vi.advanceTimersByTimeAsync(20000);
      expect(count).toBe(1);
      const first = lease.readyForInput(),
        second = lease.readyForInput();
      expect(first).toBe(second);
      expect(count).toBe(2);
      accept(Date.now() + 15000);
      await first;
      await expect(lease.readyForInput()).resolves.toBe(Date.now() + 15000);
      expect(count).toBe(2);
    } finally {
      lease.dispose();
    }
  });

  it("cannot reacquire while hidden/disposed or revive a late old acquisition", async () => {
    vi.useFakeTimers();
    let finish!: (expires: number) => void;
    const pending = new Promise<number>((acceptExpiry) => {
      finish = acceptExpiry;
    });
    const send = vi.fn((input: AvatarPresenceInput) =>
      input.active ? pending : Promise.resolve(null),
    );
    const lease = createAvatarPresenceLease(
      { agentId: "a", leadAgentId: "a", workspaceId: "w" },
      "lease",
      send,
    );
    lease.setEnabled(true);
    const old = lease.readyForInput();
    lease.setEnabled(false);
    finish(Date.now() + 15000);
    await old;
    await expect(lease.readyForInput()).rejects.toThrow("inactive");
    await vi.advanceTimersByTimeAsync(20000);
    expect(send).toHaveBeenCalledTimes(2);
    lease.dispose();
    await expect(lease.readyForInput()).rejects.toThrow("inactive");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("sends bounded heartbeats only while active, strips non-identity data and stops on disposal", async () => {
    vi.useFakeTimers();
    const send = vi.fn(async (_input: AvatarPresenceInput) => 15000);
    const lease = createAvatarPresenceLease(
      {
        agentId: "a",
        leadAgentId: "lead",
        workspaceId: "w",
        serverId: "secret-host",
        instructions: "never send",
      } as never,
      "lease",
      send,
    );
    expect(send).not.toHaveBeenCalled();
    lease.setEnabled(true);
    await vi.advanceTimersByTimeAsync(5100);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toEqual({
      agentId: "a",
      leadAgentId: "lead",
      workspaceId: "w",
      leaseId: "lease",
      sequence: 1,
      active: true,
    });
    lease.setEnabled(false);
    expect(send.mock.calls.at(-1)?.[0].active).toBe(false);
    const count = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20000);
    expect(send).toHaveBeenCalledTimes(count);
    lease.setEnabled(true);
    lease.dispose();
    await vi.advanceTimersByTimeAsync(20000);
    expect(send.mock.calls.at(-1)?.[0].active).toBe(false);
  });
  it("does not schedule a stale acquisition after hide and fails closed on RPC rejection", async () => {
    vi.useFakeTimers();
    let done!: (value: number) => void;
    const send = vi.fn(
      (_input: AvatarPresenceInput) =>
        new Promise<number>((complete) => {
          done = complete;
        }),
    );
    const lease = createAvatarPresenceLease(
      { agentId: "a", leadAgentId: "a", workspaceId: "w" },
      "lease",
      send,
    );
    lease.setEnabled(true);
    const first = done;
    lease.setEnabled(false);
    first(1);
    await vi.advanceTimersByTimeAsync(10000);
    expect(send).toHaveBeenCalledTimes(2);
    lease.dispose();
    const reject = vi.fn(async () => {
      throw Error("closed");
    });
    const failed = createAvatarPresenceLease(
      { agentId: "b", leadAgentId: "b", workspaceId: "w" },
      "other",
      reject,
    );
    failed.setEnabled(true);
    await vi.advanceTimersByTimeAsync(20000);
    expect(reject).toHaveBeenCalledTimes(1);
    failed.dispose();
  });
});

it("keeps only twelve distinct typed host audits and never parses lookalike user text", () => {
  const rows: StreamItem[] = Array.from({ length: 20 }, (_, i) => ({
    kind: "user_message",
    id: `row-${i}`,
    timestamp: new Date(i),
    text: "[Avatar touch: raw text]",
    source: "avatar_gesture",
    avatarGesture: {
      eventId: `audit-${i}`,
      receivedAt: i,
      gesture: { kind: "head_stroke", region: "head", count: 2, durationMs: 300 },
    },
  }));
  rows.push({ ...rows[19], id: "duplicate-echo" });
  rows.push({
    kind: "user_message",
    id: "human",
    timestamp: new Date(100),
    text: "[Avatar touch: cheek_poke, right_cheek, count 1, 108 ms]",
  });
  const result = avatarActivity(rows);
  expect(result).toHaveLength(AVATAR_ACTIVITY_LIMIT);
  expect(new Set(result.map((row) => row.eventId)).size).toBe(12);
  expect(result[0].eventId).toBe("audit-19");
  expect(result[0].gesture.count).toBe(2);
});
