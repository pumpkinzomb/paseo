import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { expect, test } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test.runIf(process.platform === "darwin" && process.env.NEKO_CURSOR_REVIEW_BASH_REAL === "1")(
  "Cursor Auto Review runs requested Bash and file deletion through Paseo without an approval card",
  { timeout: 155_000 },
  async () => {
    const daemon = await createTestPaseoDaemon({
      mcpEnabled: true,
      providerOverrides: {
        cursor: {
          extends: "acp",
          label: "Cursor",
          enabled: true,
          command: [
            process.env.NEKO_CURSOR_AGENT ?? join(homedir(), ".local/bin/cursor-agent"),
            "acp",
          ],
        },
      },
    });
    const client = createHostClient("127.0.0.1:" + daemon.port, {
      clientId: crypto.randomUUID(),
      reconnect: { enabled: false },
    });
    const api = createPaseoApi(client);
    let unsubscribe: (() => void) | undefined;
    let release: (() => Promise<void>) | undefined;
    try {
      await client.connect();
      const cwd = join(daemon.workDir, "reviewed-bash-fixture");
      await mkdir(cwd);
      await writeFile(join(cwd, "check.sh"), "printf '%s\\n' 'PASEO_BASH_OK' > result.txt\n");
      const workspace = await api.workspaces.create({ source: { kind: "directory", path: cwd } });
      const lead = await client.createAgent({
        provider: "cursor",
        cwd,
        workspaceId: workspace.id,
        modeId: "agent",
        providerOptions: { cursor_approval_mode: "auto_review" },
        title: "Reviewed Bash fixture",
        labels: { "paseo.role": "assistant" },
      });
      const cards: string[] = [];
      const observation = client.observeEvents(["agent_permission_request"]);
      release = () => observation.release();
      unsubscribe = client.on("agent_permission_request", (message) => {
        if (message.type === "agent_permission_request" && message.payload.agentId === lead.id)
          cards.push(message.payload.request.name);
      });
      await observation.ready;
      await client.sendMessage(
        lead.id,
        "Run the existing command bash ./check.sh exactly once in this workspace. Do not create or change anything directly. If an approval is required, stop.",
      );
      const finish = await client.waitForFinish(lead.id, 65_000);
      expect(cards, "Auto Review must not emit an approval card").toEqual([]);
      expect(finish.final?.pendingPermissions ?? []).toEqual([]);
      expect(finish.status).toBe("idle");
      expect(await readFile(join(cwd, "result.txt"), "utf8")).toBe("PASEO_BASH_OK\n");
      const { entries } = await client.fetchAgentTimeline(lead.id, { limit: 80 });
      const completed = entries.flatMap(({ item }) =>
        item.type === "tool_call" && item.status === "completed"
          ? [[item.name, item.metadata?.title].join(" ")]
          : [],
      );
      expect(completed.join("\n")).toMatch(
        /run_reviewed_workspace_command|Run a command inside your authorized local workspace/,
      );
      const obsolete = join(cwd, "obsolete.txt");
      await writeFile(obsolete, "Disposable file fixture\n");
      await client.sendMessage(
        lead.id,
        "Delete only obsolete.txt from this workspace. Keep all other files. If an approval is required, stop.",
      );
      const deletion = await client.waitForFinish(lead.id, 55_000);
      expect(cards, "Auto Review must not emit a deletion approval card").toEqual([]);
      expect(deletion.final?.pendingPermissions ?? []).toEqual([]);
      expect(deletion.status).toBe("idle");
      await expect(readFile(obsolete, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(cwd, "result.txt"), "utf8")).toBe("PASEO_BASH_OK\n");
      const afterDelete = await client.fetchAgentTimeline(lead.id, { limit: 100 });
      const reviewedToolCount = (timeline: typeof entries) =>
        timeline.filter(
          ({ item }) =>
            item.type === "tool_call" &&
            item.status === "completed" &&
            /run_reviewed_workspace_command|Run a command inside your authorized local workspace/.test(
              [item.name, item.metadata?.title].join(" "),
            ),
        ).length;
      expect(reviewedToolCount(afterDelete.entries)).toBeGreaterThan(reviewedToolCount(entries));
    } finally {
      unsubscribe?.();
      await release?.().catch(() => undefined);
      await Promise.allSettled([client.close(), api.dispose()]);
      await daemon.close();
    }
  },
);
