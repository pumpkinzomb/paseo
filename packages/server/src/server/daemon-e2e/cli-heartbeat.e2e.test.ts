import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const run = promisify(execFile);

test("agent CLI finds a heartbeat excluded by schedule ls, and can pause and verify it", async () => {
  const daemon = await createTestPaseoDaemon();
  const endpoint = `127.0.0.1:${daemon.port}`;
  const client = new DaemonClient({ url: `ws://${endpoint}/ws` });
  const cli = async (agentId: string, ...args: string[]) => {
    const { stdout } = await run(
      process.execPath,
      [
        "--conditions=source",
        "--import",
        "tsx",
        fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
        "--host",
        endpoint,
        ...args,
        "--json",
      ],
      {
        env: { ...process.env, PASEO_HOME: daemon.paseoHome, PASEO_AGENT_ID: agentId },
        timeout: 12_000,
      },
    );
    return JSON.parse(stdout) as unknown;
  };
  try {
    await client.connect();
    const makeAgent = (title: string) =>
      client.createAgent({
        provider: "claude",
        cwd: daemon.paseoHome,
        title,
        modeId: "bypassPermissions",
      });
    const own = await makeAgent("Heartbeat owner fixture");
    const other = await makeAgent("Unrelated fixture");
    const created = (await cli(
      own.id,
      "heartbeat",
      "create",
      "--cron",
      "1 1 1 1 *",
      "--name",
      "old check",
      "test prompt",
    )) as { id: string };
    expect(await cli(own.id, "schedule", "ls")).toEqual([]);
    expect(await cli(other.id, "heartbeat", "ls")).toEqual([]);
    await expect(cli(other.id, "heartbeat", "pause", created.id)).rejects.toMatchObject({
      stderr: expect.stringContaining("does not belong"),
    });
    expect(await cli(own.id, "heartbeat", "ls")).toEqual([
      expect.objectContaining({ id: created.id, name: "old check", status: "active" }),
    ]);
    expect(await cli(own.id, "heartbeat", "pause", created.id)).toMatchObject({
      id: created.id,
      status: "paused",
      nextRunAt: null,
    });
    expect(await cli(own.id, "heartbeat", "ls")).toEqual([
      expect.objectContaining({ id: created.id, status: "paused", nextRunAt: null }),
    ]);
    expect(await cli(own.id, "heartbeat", "resume", created.id)).toMatchObject({
      id: created.id,
      status: "active",
      nextRunAt: expect.any(String),
    });
  } finally {
    await client.close();
    await daemon.close();
  }
}, 90_000);
