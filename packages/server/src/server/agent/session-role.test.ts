import { toolPolicies, toolRight, toolAuthority } from "./tools/session-authority.js";
import { BUILTIN_TOOL_METADATA } from "./tools/tool-metadata.js";
import { expect, test } from "vitest";
import {
  automaticManagerTools,
  managementRecord,
  sessionRights,
  sessionRole,
} from "./session-role.js";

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

test("every built-in has an explicit policy and manager access follows handoff immediately", async () => {
  const binding = { id: "actor", bound: true };
  expect(Object.keys(toolPolicies).sort()).toEqual(Object.keys(BUILTIN_TOOL_METADATA).sort());
  const actor = {
    workspaceId: "ws",
    labels: {},
    metadata: { "paseo.coordination-role": "worker" },
    session: {},
  };
  const auth = toolAuthority(
    { serverId: "here", agentManager: { getAgent: () => actor } } as unknown as Parameters<
      typeof toolAuthority
    >[0],
    binding,
  );
  await auth.check("ensure_task_dependencies", { agentId: "actor" });
  for (const serverId of ["here", "away"]) {
    const args = { agentId: "other", serverId };
    await expect(auth.check("ensure_task_dependencies", args)).rejects.toThrow("session-policy");
    actor.metadata["paseo.coordination-role"] = "lead";
    await auth.check("ensure_task_dependencies", args);
    await auth.check("complete_task", args);
    await auth.check("external_agent", { action: "repair_codex" });
    await expect(auth.check("desktop_window", {})).rejects.toThrow("personal");
    actor.metadata["paseo.coordination-role"] = "worker";
    await expect(auth.check("complete_task", args)).rejects.toThrow("manage");
  }
  expect(
    toolRight("ensure_task_dependencies", { agentId: "actor", serverId: "other" }, binding, "here"),
  ).toBe("manage");
  expect(toolRight("external_agent", { action: "message" }, binding)).toBe("personal");
});

test("automatic execution follows the live role and each provider's mode, never the tool name", () => {
  const record = { workspaceId: "studio", labels: { "paseo.role": "assistant" } };
  for (const [provider, mode, options] of [
    ["codex", "auto-review", {}],
    ["claude", "auto", {}],
    ["cursor", "agent", { cursor_approval_mode: "auto_review" }],
    ["opencode", "build", { auto_accept: true }],
  ] as const) {
    for (const scope of [record, { ...record, labels: { "neko.coordinator": "true" } }]) {
      expect(automaticManagerTools(scope, provider, mode, options)).toBe(true);
      expect(
        automaticManagerTools(
          { ...scope, metadata: { "paseo.coordination-role": "worker" } },
          provider,
          mode,
          options,
        ),
      ).toBe(false);
      expect(
        automaticManagerTools({ ...scope, archivedAt: new Date() }, provider, mode, options),
      ).toBe(false);
      expect(automaticManagerTools(scope, provider, "plan", options)).toBe(false);
      expect(automaticManagerTools(scope, provider, "read-only", options)).toBe(false);
    }
  }
  expect(automaticManagerTools(record, "codex", "auto")).toBe(false);
  expect(automaticManagerTools(record, "claude", "default")).toBe(false);
  expect(automaticManagerTools(record, "cursor", "agent", { cursor_approval_mode: "manual" })).toBe(
    false,
  );
  expect(automaticManagerTools(record, "opencode", "build", { auto_accept: false })).toBe(false);
});
