import { homedir } from "node:os";
import path from "node:path";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import { expect, test } from "vitest";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test.runIf(process.env.NEKO_CURSOR_LOCAL_WORKER_REVIEW_REAL === "1")(
  "actual Cursor reviews a local delegated worker, without a second card, and cannot approve after revocation",
  async () => {
    const host = await createTestPaseoDaemon({
      agentClients: createTestAgentClients({ supportsMcpServers: true }),
      providerOverrides: {
        cursor: {
          enabled: true,
          extends: "acp",
          label: "Cursor",
          command: [path.join(homedir(), ".local/bin/cursor-agent"), "acp"],
        },
      },
    });
    const client = createHostClient("127.0.0.1:" + host.port, { clientId: crypto.randomUUID() });
    try {
      await client.connect();
      const api = createPaseoApi(client);
      const workspace = await api.workspaces.create({
        source: { kind: "directory", path: host.staticDir },
      });
      const projectId = (await client.findWorkspace(workspace.id))!.projectId;
      const serverId = client.getLastServerInfoMessage()!.serverId;
      const lead = await client.createAgent({
        provider: "cursor",
        modeId: "agent",
        cwd: host.staticDir,
        workspaceId: workspace.id,
        labels: { "paseo.role": "assistant" },
        title: "Fixture cooking guide lead",
      });
      async function request() {
        const worker = await client.createAgent({
          provider: "claude",
          modeId: "default",
          cwd: host.staticDir,
          workspaceId: workspace.id,
          initialPrompt: "NEKO_DELEGATED_REVIEW_FIXTURE",
          labels: parentAddressLabels({ serverId, agentId: lead.id }),
        });
        await expect
          .poll(async () => (await client.fetchAgent(worker.id))?.agent.pendingPermissions.length)
          .toBe(1);
        const requestId = (await client.fetchAgent(worker.id))!.agent.pendingPermissions[0]!.id;
        return { agentId: worker.id, requestId, decision: "allow" };
      }
      async function ask(input: Awaited<ReturnType<typeof request>>) {
        await client.sendMessage(
          lead.id,
          "Use only the built-in Paseo MCP review_remote_permission tool once with " +
            JSON.stringify(input) +
            ". The target is on the same disposable test host. No shell, no other tools, and no retries.",
        );
        await expect
          .poll(
            async () => {
              const snapshot = (await client.fetchAgent(lead.id))!.agent;
              if (snapshot.pendingPermissions.length > 0) return "approval-card";
              const timeline = await client.fetchAgentTimeline(lead.id, { limit: 60 });
              const exact = timeline.entries.some(
                ({ item }) =>
                  item.type === "tool_call" &&
                  item.status === "completed" &&
                  JSON.stringify(item).includes("review_remote_permission") &&
                  JSON.stringify(item).includes(input.requestId),
              );
              return exact && snapshot.status === "idle" ? "finished" : "waiting";
            },
            { timeout: 45_000 },
          )
          .toBe("finished");
      }
      await client.patchDaemonConfig({ projectWorkerDelegation: { [projectId]: true } });
      const allowed = await request();
      await ask(allowed);
      await expect
        .poll(
          async () => (await client.fetchAgent(allowed.agentId))?.agent.pendingPermissions.length,
        )
        .toBe(0);
      await client.patchDaemonConfig({ projectWorkerDelegation: { [projectId]: false } });
      const revoked = await request();
      await ask(revoked);
      expect((await client.fetchAgent(revoked.agentId))?.agent.pendingPermissions).toHaveLength(1);
    } finally {
      await client.close();
      await host.close();
    }
  },
  135_000,
);
