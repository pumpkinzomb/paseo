import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { AgentStorage } from "./agent-storage.js";
import { readClaudePersistedContext } from "./providers/claude/persisted-context.js";
import { claudeProjectDir } from "./providers/claude/project-dir.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { createPaseoDaemon } from "../bootstrap.js";

test("a closed Lead returns the last native measurement through the installed client path without waking Claude", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-closed-context-"));
  const logger = createTestLogger();
  let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
  let client: DaemonClient | undefined;
  try {
    const id = randomUUID();
    const sessionId = randomUUID();
    const model = "claude-fable-5-2";
    const configDir = path.join(root, "fixture-claude");
    const project = await claudeProjectDir(root, { configDir });
    await mkdir(project, { recursive: true });
    const transcript = path.join(project, sessionId + ".jsonl");
    const usage = {
      input_tokens: 2,
      cache_creation_input_tokens: 15,
      cache_read_input_tokens: 193_170,
      output_tokens: 3,
    };
    const measurement = {
      type: "assistant",
      sessionId,
      message: { role: "assistant", model, usage },
    };
    const ignored = [
      { ...measurement, sessionId: randomUUID() },
      {
        ...measurement,
        isSidechain: true,
        message: { ...measurement.message, model: "unrelated" },
      },
      {
        ...measurement,
        isApiErrorMessage: true,
        message: {
          role: "assistant",
          model: "<synthetic>",
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
    ];
    const write = async (...entries: unknown[]) =>
      writeFile(transcript, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    await write(measurement, ...ignored);
    expect(
      await readClaudePersistedContext({
        path: transcript,
        projectsRoot: path.join(configDir, "projects"),
        sessionId,
        model,
        maxTokens: 1_000_000,
      }),
    ).toMatchObject({ contextWindowUsedTokens: 193_190 });
    const store = new AgentStorage(path.join(root, ".paseo", "agents"), logger);
    const now = new Date().toISOString();
    await store.upsert({
      id,
      provider: "claude",
      cwd: root,
      createdAt: now,
      updatedAt: now,
      lastStatus: "closed",
      labels: {},
      metadata: {},
      config: { model },
      launchEnv: { CLAUDE_CONFIG_DIR: configDir },
      persistence: { provider: "claude", sessionId },
    });
    daemon = await createTestPaseoDaemon({
      daemonVersion: "0.16.55",
      paseoHomeRoot: root,
      resumeOnStartup: false,
      logger,
      daemonFactory: (config, log, options) => {
        const agentClients = { ...config.agentClients };
        delete agentClients.claude;
        return createPaseoDaemon({ ...config, agentClients }, log, options);
      },
    });
    client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await client.connect();
    const read = async () => (await client!.fetchAgent({ agentId: id }))?.agent?.lastUsage;
    expect(daemon.daemon.agentManager.getAgent(id)).toBeNull();
    expect(await read()).toMatchObject({
      contextWindowUsedTokens: 193_190,
      contextWindowMaxTokens: 1_000_000,
    });
    expect(daemon.daemon.agentManager.getAgent(id)).toBeNull();

    await write(
      measurement,
      { type: "system", subtype: "compact_boundary", sessionId },
      ...ignored,
    );
    expect(await read()).toBeUndefined();
    await write(
      measurement,
      { ...measurement, message: { ...measurement.message, model: "another-model" } },
      ...ignored,
    );
    expect(await read()).toBeUndefined();
    // Conversation rewind rebinds to a new native branch. The source
    // transcript can still exist, but its count no longer applies.
    await write(measurement, ...ignored);
    const beforeRewind = await daemon.daemon.agentStorage.get(id);
    expect(beforeRewind).toBeTruthy();
    await daemon.daemon.agentStorage.upsert({
      ...beforeRewind!,
      persistence: { provider: "claude", sessionId: randomUUID() },
    });
    expect(await read()).toBeUndefined();
    expect(daemon.daemon.agentManager.getAgent(id)).toBeNull();
  } finally {
    await client?.close();
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
