import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import type {
  Options,
  Query,
  SpawnOptions as ClaudeSpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import * as spawnUtils from "../../../../utils/spawn.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryInput } from "./query.js";
import { claudeProjectDirSync } from "./project-dir.js";

function createQueryMock(events: unknown[]): Query {
  let index = 0;
  return {
    next: vi.fn(async () =>
      index < events.length
        ? { done: false, value: events[index++] }
        : { done: true, value: undefined },
    ),
    return: vi.fn(async () => ({ done: true, value: undefined })),
    interrupt: vi.fn(async () => undefined),
    close: vi.fn(() => undefined),
    setPermissionMode: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    supportedModels: vi.fn(async () => [{ value: "opus", displayName: "Opus" }]),
    supportedCommands: vi.fn(async () => []),
    rewindFiles: vi.fn(async () => ({ canRewind: true })),
    [Symbol.asyncIterator]() {
      return this;
    },
  } as Query;
}

function createChildProcessStub(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  child.stderr = new EventEmitter() as ChildProcess["stderr"];
  return child;
}

describe("Claude spawn override", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("detached continuation retains the Claude session but disables native and MCP tools", async () => {
    const id = "d9a3d479-1b24-49b3-b921-eeb9aa881c15";
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      expect(options).toMatchObject({
        resume: id,
        cwd: process.cwd(),
        tools: [],
        allowedTools: [],
        mcpServers: {},
        strictMcpConfig: true,
        settingSources: [],
        skills: [],
        plugins: [],
        permissionMode: "default",
        allowDangerouslySkipPermissions: false,
        enableFileCheckpointing: false,
        settings: { disableAllHooks: true },
      });
      expect(options.extraArgs).toBeUndefined();
      expect(options.hooks).toBeUndefined();
      return createQueryMock([
        { type: "system", subtype: "init", session_id: id, permissionMode: "default", model: "opus" },
        { type: "assistant", message: { content: "still here" } },
        { type: "result", subtype: "success", total_cost_usd: 0 },
      ]);
    });
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const originalCwd = "/Volumes/disconnected-fixture/source";
    const configDir = mkdtempSync(path.join(tmpdir(), "paseo-claude-detached-fixture-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    try {
      const projectDir = claudeProjectDirSync(originalCwd, { configDir });
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(path.join(projectDir, `${id}.jsonl`), "");
      const session = await client.resumeSession({ provider: "claude", sessionId: id }, {
        cwd: process.cwd(),
        detachedLeadProjectCwd: originalCwd,
        providerOptions: { allowedTools: ["Bash"] },
      });
      try {
        await session.run("continue chatting");
        expect(queryFactory).toHaveBeenCalledOnce();
        expect(session.describePersistence()?.sessionId).toBe(id);
        expect(session.describePersistence()?.metadata?.cwd).toBe(originalCwd);
      } finally {
        await session.close();
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  test("bypasses the shell when spawning Claude Code", async () => {
    let capturedOptions: Options | undefined;
    const queryFactory = vi.fn(({ options }: ClaudeQueryInput) => {
      capturedOptions = options;
      return createQueryMock([
        {
          type: "system",
          subtype: "init",
          session_id: "claude-spawn-shell-regression-session",
          permissionMode: "default",
          model: "opus",
        },
        {
          type: "assistant",
          message: { content: "done" },
        },
        {
          type: "result",
          subtype: "success",
          usage: {
            input_tokens: 1,
            cache_read_input_tokens: 0,
            output_tokens: 1,
          },
          total_cost_usd: 0,
        },
      ]);
    });
    const spawnSpy = vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(createChildProcessStub());
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      queryFactory,
      resolveBinary: async () => "/test/claude/bin",
    });
    const session = await client.createSession({
      provider: "claude",
      cwd: process.cwd(),
    });

    try {
      await session.run("spawn shell regression");
      capturedOptions?.spawnClaudeCodeProcess?.({
        command: "node",
        args: ["claude.js", "--mcp-config", '{"mcpServers":{"paseo":{"type":"http"}}}'],
        cwd: process.cwd(),
        env: {},
        signal: new AbortController().signal,
      } satisfies ClaudeSpawnOptions);
    } finally {
      await session.close();
    }

    const claudeSpawnCall = spawnSpy.mock.calls.find(([, args]) => args[0] === "claude.js");
    expect(claudeSpawnCall).toBeDefined();
    const spawnOptions = claudeSpawnCall?.[2];
    expect(spawnOptions?.shell).toBe(false);
  });
});
