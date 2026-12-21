import { DaemonClient } from "../test-utils/daemon-client.js";
import { randomUUID } from "node:crypto";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test("owner socket transfers a large video in bounded ranges and rejects changed files", async () => {
  const server = await createTestPaseoDaemon({ agentClients: createTestAgentClients({}) });
  const client = new DaemonClient({
    url: "ws://127.0.0.1:" + server.port + "/ws",
    clientId: randomUUID(),
    reconnect: { enabled: false },
    socketPath: server.ownerEndpoint,
  });
  const name = "large.mp4",
    path = join(server.workDir, name),
    total = 65 * 1024 * 1024 + 3,
    chunk = 4 * 1024 * 1024;
  try {
    const file = await open(path, "wx");
    try {
      for (let offset = 0; offset < total; offset += chunk)
        await file.writeFile(Buffer.alloc(Math.min(total - offset, chunk), offset / chunk + 1));
    } finally {
      await file.close();
    }
    await client.connect();
    expect(await client.requestDownloadToken(server.workDir, name)).toMatchObject({
      supportsRanges: true,
      size: total,
    });
    let revision: string | undefined;
    for (let offset = 0; offset < total; offset += chunk) {
      const length = Math.min(total - offset, chunk);
      const result = await client.readFileConditional(server.workDir, name, {
        maxBytes: length,
        downloadRange: { offset, length, total, revision },
      });
      if (result.status !== "modified") throw Error("Missing range");
      expect(result.revision).toBeTruthy();
      revision ??= result.revision;
      expect(result.revision).toBe(revision);
      expect(Buffer.alloc(length, offset / chunk + 1).equals(result.bytes)).toBe(true);
    }
    await writeFile(path, "changed");
    await expect(
      client.readFileConditional(server.workDir, name, {
        maxBytes: 1,
        downloadRange: { offset: 1, length: 1, total, revision },
      }),
    ).rejects.toThrow(/changed/i);
  } finally {
    await client.close();
    await server.close();
  }
}, 60000);
