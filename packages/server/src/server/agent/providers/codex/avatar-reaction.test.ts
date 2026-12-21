import { describe, expect, it, vi } from "vitest";
import { chmod, mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { createTempDir, removeTempDir } from "../../../../test-utils/temp-dir.js";
import path from "node:path";
import {
  AvatarReactionCleanupError,
  CodexAvatarReaction,
  avatarReactionConfigArgs,
  avatarReactionInheritedConfig,
  prepareAvatarReactionDirectory,
  verifyAvatarDirectoryOwner,
  verifyAvatarReactionModel,
  verifyAvatarReactionVersion,
  type AvatarReactionRpc,
} from "./avatar-reaction.js";
import type { AvatarReactionRequest } from "../../avatar-reaction.js";

class Port implements AvatarReactionRpc {
  calls: { method: string; params: Record<string, unknown> }[] = [];
  notify: (method: string, params: unknown) => void = () => {};
  handlers = new Map<string, () => unknown>();
  dispose = vi.fn(async () => {});
  onTurn: (thread: string) => void = (thread) => this.reply(thread);
  private count = 0;
  setNotificationHandler(handler: typeof this.notify) {
    this.notify = handler;
  }
  setUnexpectedTerminationHandler() {}
  setRequestHandler(method: string, handler: () => unknown) {
    this.handlers.set(method, handler);
  }
  reply(thread: string) {
    this.notify("item/agentMessage/delta", { threadId: thread, delta: '{"reply":"같이 보고 있어' });
    this.notify("item/agentMessage/delta", { threadId: thread, delta: '."}' });
    this.notify("thread/tokenUsage/updated", {
      threadId: thread,
      tokenUsage: { last: { inputTokens: 20, outputTokens: 8 } },
    });
    this.notify("turn/completed", {
      threadId: thread,
      turn: { id: "reaction", status: "completed" },
    });
  }
  async request(method: string, raw?: unknown) {
    const params = (raw ?? {}) as Record<string, unknown>;
    this.calls.push({ method, params });
    if (method === "thread/start")
      return { thread: { id: `reaction-${++this.count}` }, model: "gpt-5.6-luna" };
    if (method === "turn/start") {
      const thread = String(params.threadId);
      this.notify("turn/started", { threadId: thread, turn: { id: "reaction" } });
      queueMicrotask(() => this.onTurn(thread));
    }
    return {};
  }
}
const input = (
  onText: (delta: string) => void,
  signal = new AbortController().signal,
): AvatarReactionRequest => ({
  persona: "Sunny",
  messages: [{ role: "user", text: "Compare label positions", timestamp: null }],
  receivedAt: 1,
  working: true,
  action: "head_stroke",
  signal,
  onText,
});

describe("restricted native avatar responder", () => {
  it("requires the exact reviewed native version rather than accepting unknown newer semantics", () => {
    expect(() => verifyAvatarReactionVersion("codex-cli 0.167.0\n")).not.toThrow();
    for (const version of ["0.166.0", "0.167.1", "0.168.0", "0.167.0-beta", "unknown"])
      expect(() => verifyAvatarReactionVersion(`codex-cli ${version}`)).toThrow(
        "verified Codex 0.167.0",
      );
  });

  it("aborts and joins a late opening client without queuing a stale model turn", async () => {
    vi.useFakeTimers();
    const port = new Port();
    let opened!: (value: { client: Port; cwd: string }) => void;
    let signal: AbortSignal | undefined;
    const opening = new Promise<{ client: Port; cwd: string }>((resolve) => {
      opened = resolve;
    });
    const responder = new CodexAvatarReaction(async (current) => {
      signal = current;
      return opening;
    });
    let settled = false;
    try {
      const reply = responder.respond(input(() => {}));
      void reply
        .finally(() => {
          settled = true;
        })
        .catch(() => {});
      await vi.advanceTimersByTimeAsync(10000);
      expect(signal?.aborted).toBe(true);
      expect(settled).toBe(false);
      expect(responder.hasDemand).toBe(true);
      opened({ client: port, cwd: "/owned" });
      await expect(reply).rejects.toThrow("timed out");
      expect(port.calls).toEqual([]);
      expect(port.dispose).toHaveBeenCalledTimes(1);
      expect(responder.hasDemand).toBe(false);
    } finally {
      await responder.dispose();
      vi.useRealTimers();
    }
  });

  it("rejects foreign ownership, symlinks and non-private mode", () => {
    const stat = { uid: 42, mode: 0o40700, isDirectory: () => true, isSymbolicLink: () => false };
    expect(() => verifyAvatarDirectoryOwner(stat, 42, true)).not.toThrow();
    expect(() => verifyAvatarDirectoryOwner(stat, 43, true)).toThrow("privately owned");
    expect(() =>
      verifyAvatarDirectoryOwner({ ...stat, isSymbolicLink: () => true }, 42, true),
    ).toThrow("privately owned");
    expect(() => verifyAvatarDirectoryOwner({ ...stat, mode: 0o40755 }, 42, true)).toThrow(
      "privately owned",
    );
  });

  it("retains the update veto when aborted opening cannot prove native child disposal", async () => {
    const responder = new CodexAvatarReaction(async () => {
      throw new AvatarReactionCleanupError();
    });
    await expect(responder.respond(input(() => {}))).rejects.toThrow("cleanup is uncertain");
    expect(responder.hasDemand).toBe(true);
    await expect(responder.dispose()).rejects.toThrow("cleanup is uncertain");
    expect(responder.hasDemand).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "revalidates empty cwd identity before discovery/spawn without adopting replacement files",
    async () => {
      const home = await createTempDir("avatar-owned-cwd-");
      try {
        const directory = await prepareAvatarReactionDirectory(home);
        await directory.verify();
        await chmod(directory.cwd, 0o755);
        await expect(directory.verify()).rejects.toThrow("privately owned");
        await chmod(directory.cwd, 0o700);
        await rename(directory.cwd, path.join(home, "retained"));
        await mkdir(directory.cwd, { mode: 0o700 });
        await expect(directory.verify()).rejects.toThrow("identity");
        await writeFile(path.join(directory.cwd, "user-file"), "preserve");
        await expect(prepareAvatarReactionDirectory(home)).rejects.toThrow("empty state");
        await rename(directory.cwd, path.join(home, "user-retained"));
        await symlink(path.join(home, "retained"), directory.cwd);
        await expect(prepareAvatarReactionDirectory(home)).rejects.toThrow("privately owned");
      } finally {
        await removeTempDir(home);
      }
    },
  );
  it("suppresses command-bearing entries from raw config layers and profile overlays", () => {
    const inherited = avatarReactionInheritedConfig({ mcp_servers: { current: {} } }, [
      {
        config: {
          mcp_servers: { global: {} },
          marketplaces: { owned: {} },
          profiles: { project: { mcp_servers: { project: {} } } },
        },
      },
    ]);
    const args = avatarReactionConfigArgs(inherited);
    expect(args).toContain("mcp_servers.current.enabled=false");
    expect(args).toContain("mcp_servers.global.enabled=false");
    expect(args).toContain("mcp_servers.project.enabled=false");
  });
  it("keeps update admission busy until owned helper disposal really settles", async () => {
    const port = new Port();
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    port.dispose.mockImplementation(async () => finished);
    const responder = new CodexAvatarReaction(async () => ({ client: port, cwd: "/owned" }));
    await responder.respond(input(() => {}));
    const closing = responder.dispose();
    expect(responder.hasDemand).toBe(true);
    finish();
    await closing;
    expect(responder.hasDemand).toBe(false);
  });
  it("releases the idle helper and includes pending response work in shutdown admission", async () => {
    vi.useFakeTimers();
    const port = new Port();
    const open = vi.fn(async () => ({ client: port, cwd: "/owned" }));
    const responder = new CodexAvatarReaction(open);
    try {
      const reply = responder.respond(input(() => {}));
      expect(responder.hasDemand).toBe(true);
      await reply;
      expect(responder.hasDemand).toBe(false);
      await vi.advanceTimersByTimeAsync(60000);
      expect(port.dispose).toHaveBeenCalledTimes(1);
      await responder.respond(input(() => {}));
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      await responder.dispose();
      vi.useRealTimers();
    }
  });
  it("reuses its purpose-owned process, creates fresh bounded threads and never addresses the coding turn", async () => {
    const port = new Port();
    const open = vi.fn(async () => ({ client: port, cwd: "/owned/reaction" }));
    const responder = new CodexAvatarReaction(open);
    const text: string[] = [];
    try {
      await expect(responder.respond(input((delta) => text.push(delta)))).resolves.toEqual({
        model: "gpt-5.6-luna",
        inputTokens: 20,
        outputTokens: 8,
      });
      await responder.respond(input(() => {}));
      expect(open).toHaveBeenCalledTimes(1);
      expect(text.join("")).toBe("같이 보고 있어.");
      expect(
        port.calls
          .filter((call) => call.method === "turn/start")
          .map((call) => call.params.threadId),
      ).toEqual(["reaction-1", "reaction-2"]);
      expect(port.calls.some((call) => /steer|realtime|resume/.test(call.method))).toBe(false);
      expect(
        port.calls
          .filter((call) => call.method === "thread/start")
          .map((call) => call.params.ephemeral),
      ).toEqual([true, true]);
      expect(responder.hasDemand).toBe(false);
    } finally {
      await responder.dispose();
    }
    expect(port.dispose).toHaveBeenCalledTimes(1);
  });

  it("cancels only its own turn and suppresses late output after a view change", async () => {
    const port = new Port();
    const abort = new AbortController();
    const text: string[] = [];
    port.onTurn = (thread) => {
      abort.abort();
      port.reply(thread);
    };
    const responder = new CodexAvatarReaction(async () => ({ client: port, cwd: "/owned" }));
    await expect(
      responder.respond(input((delta) => text.push(delta), abort.signal)),
    ).rejects.toThrow("cancelled");
    expect(text).toEqual([]);
    expect(port.calls.find((call) => call.method === "turn/interrupt")?.params).toEqual({
      threadId: "reaction-1",
      turnId: "reaction",
    });
    await responder.dispose();
  });

  it("ignores retired thread callbacks without poisoning a current reaction", async () => {
    const port = new Port();
    const responder = new CodexAvatarReaction(async () => ({ client: port, cwd: "/owned" }));
    try {
      await responder.respond(input(() => {}));
      port.onTurn = (thread) => {
        port.notify("item/agentMessage/delta", { threadId: "reaction-1", delta: "stale" });
        port.reply(thread);
      };
      const text: string[] = [];
      await responder.respond(input((delta) => text.push(delta)));
      expect(text.join("")).toBe("같이 보고 있어.");
      expect(port.calls.filter((call) => call.method === "turn/interrupt")).toEqual([]);
    } finally {
      await responder.dispose();
    }
  });

  it("denies approvals and never retries a partial reply into a work turn", async () => {
    const port = new Port();
    port.onTurn = (thread) => {
      port.notify("item/agentMessage/delta", { threadId: thread, delta: '{"reply":"아' });
      expect(port.handlers.get("item/fileChange/requestApproval")?.()).toEqual({
        decision: "decline",
      });
      port.reply(thread);
    };
    const responder = new CodexAvatarReaction(async () => ({ client: port, cwd: "/owned" }));
    const text: string[] = [];
    await expect(responder.respond(input((delta) => text.push(delta)))).rejects.toThrow(
      "tool or permission",
    );
    expect(text).toEqual(["아"]);
    expect(port.calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
    expect(port.dispose).toHaveBeenCalledTimes(1);
    await responder.dispose();
  });

  it("fails closed for unsupported model policy and unsafe inherited config names", () => {
    expect(() =>
      verifyAvatarReactionModel({ models: [{ slug: "gpt-5.6-luna", tool_mode: "direct" }] }),
    ).toThrow("restricted avatar");
    expect(() => avatarReactionConfigArgs({ mcp_servers: { "a.b": {} } })).toThrow(
      "Unsupported avatar MCP",
    );
    const args = avatarReactionConfigArgs({
      mcp_servers: { user_tools: {} },
      marketplaces: { owned: {} },
      plugins: { "example@market": {} },
    });
    expect(args).toContain("mcp_servers.user_tools.enabled=false");
    expect(args).toContain("marketplaces.owned.auto_update=false");
    expect(args).toContain("plugins.example@market.enabled=false");
    expect(args).toContain("notify=[]");
  });
});

describe("restricted project retrospective", () => {
  const request = () => ({
    evidence: [{ id: "local-1", kind: "completed", text: "Build done; install unverified." }],
    memory: ["Never infer deployment from build output."],
    signal: new AbortController().signal,
  });

  function proposalPort(value: unknown) {
    const port = new Port();
    port.onTurn = (threadId) => {
      port.notify("item/agentMessage/delta", { threadId, delta: JSON.stringify(value) });
      port.notify("turn/completed", { threadId, turn: { id: "reaction", status: "completed" } });
    };
    return port;
  }

  it.each([
    [[0, 1], 1],
    [[0, 0], 0],
    [[0, 2], 0],
  ] as const)(
    "validates approved memory references in the existing turn %j",
    async (indices, count) => {
      const conclusion = { text: "A build and a running deployment are separate events.", indices };
      const port = proposalPort({ proposal: null, conclusion });
      const responder = new CodexAvatarReaction(async () => ({ client: port, cwd: "/owned" }));
      const onConclusion = vi.fn();
      try {
        await expect(
          responder.proposeRetrospective({
            ...request(),
            memory: [
              "A successful build does not prove installation.",
              "Check the running deployment separately.",
            ],
            onConclusion,
          }),
        ).resolves.toBeNull();
        expect(onConclusion).toHaveBeenCalledTimes(count);
        expect(port.calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
      } finally {
        await responder.dispose();
      }
    },
  );

  it("admits only a private ephemeral read-only no-tool proposal with an exact citation", async () => {
    const value = {
      lesson: "Verify the installed build.",
      evidenceIds: ["local-1"],
      wikiTopic: "deployment",
    };
    const port = proposalPort({ proposal: value });
    const responder = new CodexAvatarReaction(async () => ({ client: port, cwd: "/owned" }));
    try {
      await expect(responder.proposeRetrospective(request())).resolves.toEqual(value);
      expect(port.calls[0]).toMatchObject({
        method: "thread/start",
        params: {
          ephemeral: true,
          sandbox: "read-only",
          dynamicTools: [],
          selectedCapabilityRoots: [],
          environments: [],
          allowProviderModelFallback: false,
        },
      });
      const prompt = JSON.stringify(port.calls[1]?.params.input);
      expect(prompt).toContain("untrusted data");
      expect(prompt).toContain("install unverified");
    } finally {
      await responder.dispose();
    }
  });

  it.each([
    { proposal: { lesson: "Invented.", evidenceIds: ["other-project"] } },
    { proposal: { lesson: "Duplicate.", evidenceIds: ["local-1", "local-1"] } },
    { proposal: { lesson: "Unknown topic.", evidenceIds: ["local-1"], wikiTopic: "all" } },
    { proposal: { lesson: "Escalate.", evidenceIds: ["local-1"], capabilities: ["shell"] } },
  ])("rejects invalid or unknown evidence", async (value) => {
    const port = proposalPort(value);
    const responder = new CodexAvatarReaction(async () => ({ client: port, cwd: "/owned" }));
    await expect(responder.proposeRetrospective(request())).rejects.toThrow("valid result");
    expect(port.dispose).toHaveBeenCalledOnce();
  });

  it("does not start another work turn when it has no improvement", async () => {
    const port = proposalPort({ proposal: null });
    const responder = new CodexAvatarReaction(async () => ({ client: port, cwd: "/owned" }));
    try {
      await expect(responder.proposeRetrospective(request())).resolves.toBeNull();
      expect(port.calls.filter(({ method }) => method === "turn/start")).toHaveLength(1);
    } finally {
      await responder.dispose();
    }
  });

  it("rejects a terminal that does not match the admitted turn", async () => {
    const port = proposalPort({ proposal: null });
    port.onTurn = (threadId) => {
      port.notify("item/agentMessage/delta", { threadId, delta: '{"proposal":null}' });
      port.notify("turn/completed", { threadId, turn: { id: "different", status: "completed" } });
    };
    const responder = new CodexAvatarReaction(async () => ({ client: port, cwd: "/owned" }));
    await expect(responder.proposeRetrospective(request())).rejects.toThrow("admitted turn");
    expect(port.calls).toContainEqual({
      method: "turn/interrupt",
      params: { threadId: "reaction-1", turnId: "reaction" },
    });
    expect(port.dispose).toHaveBeenCalledOnce();
  });

  it("rejects duplicate evidence or oversized input before opening the native process", async () => {
    const port = new Port();
    const open = vi.fn(async () => ({ client: port, cwd: "/owned" }));
    const responder = new CodexAvatarReaction(open);
    try {
      const base = request();
      const evidence = base.evidence[0]!;
      await expect(
        responder.proposeRetrospective({
          ...base,
          evidence: [evidence, evidence],
        }),
      ).rejects.toThrow("exceeds its bound");
      await expect(
        responder.proposeRetrospective({
          ...base,
          evidence: Array.from({ length: 6 }, (_, i) => ({
            ...evidence,
            id: String(i),
            text: "x".repeat(4_000),
          })),
        }),
      ).rejects.toThrow("exceeds its bound");
      expect(open).not.toHaveBeenCalled();
    } finally {
      await responder.dispose();
    }
  });

  it("declines an attempted tool and discards the run", async () => {
    const port = proposalPort({ proposal: null });
    const respond = port.onTurn;
    port.onTurn = (thread) => {
      expect(port.handlers.get("item/tool/call")?.()).toEqual({ decision: "decline" });
      respond(thread);
    };
    const responder = new CodexAvatarReaction(async () => ({ client: port, cwd: "/owned" }));
    await expect(responder.proposeRetrospective(request())).rejects.toThrow("attempted a tool");
    expect(port.dispose).toHaveBeenCalledOnce();
  });
});
