import { mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const run = promisify(execFile);

test("agent CLI and original owner host keep a Heartbeat manageable after the project path moves", async () => {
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
    const original = join(daemon.paseoHome, "original-project");
    const relocated = join(daemon.paseoHome, "relocated-project");
    await mkdir(original);
    const makeAgent = (title: string, cwd = daemon.paseoHome) =>
      client.createAgent({
        provider: "claude",
        cwd,
        title,
        modeId: "bypassPermissions",
      });
    const own = await makeAgent("Heartbeat owner fixture", original);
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
    await rename(original, relocated);
    await expect(stat(original)).rejects.toMatchObject({ code: "ENOENT" });
    const ownerSchedules = await client.scheduleList();
    expect(ownerSchedules.schedules).toEqual([
      expect.objectContaining({
        id: created.id,
        target: { type: "agent", agentId: own.id },
        status: "active",
      }),
    ]);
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
    const result = await client.schedulePause({ id: created.id });
    expect(result.schedule).toMatchObject({
      id: created.id,
      target: { type: "agent", agentId: own.id },
      status: "paused",
      nextRunAt: null,
    });
    expect((await client.scheduleInspect({ id: created.id })).schedule?.runs).toEqual([]);
    await expect(stat(original)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await client.close();
    await daemon.close();
  }
}, 90_000);
