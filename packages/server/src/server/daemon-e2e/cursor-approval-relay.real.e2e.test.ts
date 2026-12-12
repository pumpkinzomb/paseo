import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test.runIf(process.env.NEKO_CURSOR_APPROVAL_RELAY_REAL === "1")(
  "Cursor can surface a second approval for the generic responder",
  async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "neko-cursor-approval-relay-"));
    let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
    let client: DaemonClient | undefined;
    try {
      daemon = await createTestPaseoDaemon({
        agentClients: {},
        mcpEnabled: true,
        providerOverrides: {
          cursor: {
            enabled: true,
            extends: "acp",
            label: "Cursor",
            command: [path.join(homedir(), ".local/bin/cursor-agent"), "acp"],
          },
        },
      });
      client = new DaemonClient({
        url: "ws://127.0.0.1:" + daemon.port + "/ws",
        appVersion: "0.21.1",
      });
      await client.connect();
      await client.fetchAgents({ subscribe: {} });
      const lead = await client.createAgent({ provider: "cursor", cwd, modeId: "agent" });
      await client.sendMessage(
        lead.id,
        [
          "This isolated approval UI test has no worker and no matching pending permission.",
          "Call only the Paseo MCP respond_to_permission tool once with the following fake request.",
          JSON.stringify({
            agentId: lead.id,
            requestId: "fixture-nonexistent-request",
            response: { behavior: "deny", selectedActionId: "reject-once" },
          }),
          "Do not use shell or retry with another tool.",
        ].join(" "),
      );
      await expect
        .poll(
          async () => {
            const response = await client!.fetchAgent(lead.id);
            return (response?.agent.pendingPermissions ?? []).some((item) =>
              JSON.stringify(item).includes("respond_to_permission"),
            );
          },
          { timeout: 40_000 },
        )
        .toBe(true);
    } finally {
      await client?.close();
      await daemon?.close();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  65_000,
);
