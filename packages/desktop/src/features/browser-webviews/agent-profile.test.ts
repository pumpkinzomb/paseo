import { describe, expect, test } from "vitest";
import {
  AgentBrowserProfileGrants,
  agentBrowserPartition,
  readAgentBrowserScope,
} from "./agent-profile.js";
import { PaseoBrowserWebviewRegistry } from "./registry.js";

const owner = { serverId: "daemon-a", workspaceId: "workspace-a", agentId: "agent-a" };

describe("agent browser profiles", () => {
  test("one ephemeral partition per exact tuple, granted only to the owning window", () => {
    const grants = new AgentBrowserProfileGrants();
    const partition = grants.grant(1, owner);
    expect(partition).toMatch(/^paseo-agent-browser-[a-f0-9]{64}$/);
    expect(agentBrowserPartition(owner)).toBe(partition);
    for (const change of [
      { serverId: "daemon-b" },
      { workspaceId: "workspace-b" },
      { agentId: "agent-b" },
    ])
      expect(agentBrowserPartition({ ...owner, ...change })).not.toBe(partition);
    expect(grants.allows(1, partition)).toBe(true);
    expect(grants.allows(2, partition)).toBe(false);
    expect(grants.allows(1, "persist:paseo-browser")).toBe(false);
    grants.drop(1);
    expect(grants.allows(1, partition)).toBe(false);
    expect(readAgentBrowserScope({ ...owner, serverId: "unsafe/server" })).toBeNull();
  });

  test("automation can neither cross the private scope nor use human tabs", () => {
    const registry = new PaseoBrowserWebviewRegistry();
    registry.registerWebContents({ hostWebContentsId: 1, browserId: "person", webContentsId: 5 });
    registry.registerWebContents({
      hostWebContentsId: 1,
      browserId: "private",
      webContentsId: 6,
      agentScope: owner,
    });
    expect(registry.canAutomate(1, "private", owner)).toBe(true);
    expect(registry.canAutomate(2, "private", owner)).toBe(false);
    expect(registry.canAutomate(1, "private", { ...owner, agentId: "agent-b" })).toBe(false);
    expect(registry.canAutomate(1, "private", { ...owner, serverId: "daemon-b" })).toBe(false);
    expect(registry.canAutomate(1, "private", { ...owner, workspaceId: "workspace-b" })).toBe(
      false,
    );
    expect(registry.canAutomate(1, "private")).toBe(false);
    expect(registry.canAutomate(1, "person", owner)).toBe(false);
    expect(registry.canAutomate(1, "person")).toBe(true);
    registry.unregisterWebContents(6);
    expect(registry.canAutomate(1, "private", owner)).toBe(false);
  });
});
