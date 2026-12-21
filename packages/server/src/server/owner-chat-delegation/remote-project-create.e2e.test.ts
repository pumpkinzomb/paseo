import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createToolHosts } from "../agent/host-operations/index.js";
import { ConnectedHosts } from "../connected-hosts/index.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createExactRemoteProjectLead, parseRemoteProjectCreate } from "./remote-project-create.js";

test(
  "actual destination daemon creates an independent Lead under the protected scoped route",
  { timeout: 45_000 },
  async () => {
    const remote = await createTestPaseoDaemon();
    const hosts = new ConnectedHosts({
      home: join(remote.workDir, "book-hosts"),
      self: {
        serverId: "book",
        label: "Book",
      },
    });
    try {
      const discovery = new DaemonClient({
        url: `ws://127.0.0.1:${remote.port}/ws`,
        clientId: "remote-project-test-discovery",
      });
      let serverId: string;
      try {
        await discovery.connect();
        serverId = discovery.getLastServerInfoMessage()!.serverId;
      } finally {
        await discovery.close();
      }
      await hosts.add(
        { connection: `127.0.0.1:${remote.port}`, expectedServerId: serverId, label: "Mini" },
        { sourceId: "fixture-owner", manageSources: true },
      );
      await expect
        .poll(async () => (await hosts.list()).hosts[0]?.status, { timeout: 10000 })
        .toBe("online");
      const target = parseRemoteProjectCreate(
        `/remote-project ${serverId} "${remote.workDir}" "Project fixture" claude/sonnet`,
      );
      const route = createToolHosts(hosts);
      const run = (permissions: ("workspace.manage" | "workspace.write")[]) =>
        route.useConfidential!(
          serverId,
          (client) =>
            createExactRemoteProjectLead(client, target, {
              requestIdentity: "owner-chat-fixture",
              assertCurrent() {},
            }),
          AbortSignal.timeout(20_000),
          permissions,
        );
      await expect(run(["workspace.write"])).rejects.toThrow();
      await expect(readdir(remote.workDir)).resolves.not.toContain("Project fixture");
      const result = await run(["workspace.manage", "workspace.write"]);
      expect(result.directoryPath).toBe(join(remote.workDir, "Project fixture"));
      expect(await readdir(result.directoryPath)).toEqual([]);
      expect(remote.daemon.agentManager.getAgent(result.agentId)).toMatchObject({
        workspaceId: result.workspaceId,
      });
    } finally {
      await hosts.close();
      await remote.close();
    }
  },
);
