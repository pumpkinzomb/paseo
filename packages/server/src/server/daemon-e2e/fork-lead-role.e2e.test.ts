import { createHostClient } from "@getpaseo/client/node";
import { expect, test } from "vitest";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test("fork create defaults to ordinary agent, while an explicit role creates an independent Lead", async () => {
  const host = await createTestPaseoDaemon();
  const client = createHostClient(`127.0.0.1:${host.port}`, { clientId: "fork-role-fixture" });
  try {
    await client.connect();
    const workspace = (
      await client.createWorkspace({
        source: { kind: "directory", path: host.paseoHome },
      })
    ).workspace!;
    const source = await client.createAgent({
      provider: "claude",
      cwd: host.paseoHome,
      workspaceId: workspace.id,
      labels: { "paseo.role": "assistant", "fixture.source-only": "never-copy" },
      initialPrompt: "Existing conversation",
    });
    const fork = await client.buildAgentForkContext(source.id);
    expect(fork.attachment?.text).toContain("Existing conversation");
    const setup = {
      provider: "claude",
      cwd: host.paseoHome,
      workspaceId: workspace.id,
      attachments: [fork.attachment!],
      initialPrompt: "Continue review",
    } as const;
    const ordinary = await client.createAgent({ ...setup, attachments: [...setup.attachments] });
    expect(ordinary.labels["paseo.role"]).toBeUndefined();
    const lead = await client.createAgent({
      ...setup,
      attachments: [...setup.attachments],
      labels: { "paseo.role": "assistant" },
    });
    expect(lead.labels).toEqual({ "paseo.role": "assistant" });
    expect(lead.id).not.toBe(source.id);
    expect((await client.fetchAgent(source.id))?.agent.labels["fixture.source-only"]).toBe(
      "never-copy",
    );
    expect((await client.fetchAgent(source.id))?.agent.archivedAt).toBeFalsy();
  } finally {
    await client.close();
    await host.close();
  }
}, 30_000);
