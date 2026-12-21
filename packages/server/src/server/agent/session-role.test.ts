import { expect, test } from "vitest";
import { managementRecord, sessionRights, sessionRole } from "./session-role.js";

test("exactly three session roles. Parent, host and model do not override explicit handoffs", () => {
  expect(Object.keys(sessionRights).sort()).toEqual(["coordinator", "lead", "worker"]);
  for (const provider of ["claude", "codex", "cursor", "opencode"]) {
    const assistant = { provider, workspaceId: "room", labels: { "paseo.role": "assistant" } };
    const child = {
      ...assistant,
      labels: { ...assistant.labels, "paseo.parent-agent-id": "another" },
    };
    expect(sessionRole(assistant)).toBe("lead");
    expect(sessionRole(child)).toBe("worker");
    for (const record of [assistant, child]) {
      const promoted = { ...record, metadata: { "paseo.coordination-role": "lead" } };
      expect(managementRecord(promoted)).toBe(true);
      expect(sessionRights[sessionRole(promoted)].personal).toBe(false);
      for (const invalid of [
        { owner: {} },
        { internal: true },
        { background: true },
        { archivedAt: new Date() },
      ])
        expect(managementRecord({ ...promoted, ...invalid })).toBe(false);
      expect(
        managementRecord({ ...record, metadata: { "paseo.coordination-role": "worker" } }),
      ).toBe(false);
    }
  }
});
