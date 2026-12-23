import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { automationProviders } from "@getpaseo/protocol/session-automation";
import { toolPolicies, toolRight, toolAuthority } from "./tools/session-authority.js";
import { BUILTIN_TOOL_METADATA } from "./tools/tool-metadata.js";
import { expect, test } from "vitest";
import {
  automaticManagerTools,
  automaticSwitchDefaults,
  managementRecord,
  sessionRights,
  sessionRole,
} from "./session-role.js";

test("exactly three session roles. Parent, host and model do not override explicit handoffs", () => {
  expect(Object.keys(sessionRights).sort()).toEqual(["coordinator", "lead", "worker"]);
  for (const provider of automationProviders) {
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
    await auth.check("desktop_window", { action: "desktop" });
    await auth.check("external_agent", { action: "read", nativeApp: "duet" });
    await auth.check("external_agent", { action: "message", nativeApp: "dot" });
    actor.metadata["paseo.coordination-role"] = "worker";
    await expect(auth.check("complete_task", args)).rejects.toThrow("manage");
    await expect(auth.check("desktop_window", { action: "desktop" })).rejects.toThrow("manage");
    await expect(
      auth.check("external_agent", { action: "message", nativeApp: "dot" }),
    ).rejects.toThrow("manage");
  }
  expect(
    toolRight("ensure_task_dependencies", { agentId: "actor", serverId: "other" }, binding, "here"),
  ).toBe("manage");
  expect(toolRight("external_agent", { action: "message" }, binding)).toBe("manage");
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

test("live management automation translates all provider pairs without copying provider settings", () => {
  const providers = automationProviders;
  const lead = { workspaceId: "room", labels: { "paseo.role": "assistant" } };
  const worker = { ...lead, metadata: { "paseo.coordination-role": "worker" } };
  for (const from of providers) {
    const initial = automaticSwitchDefaults(lead, "codex", "auto-review", {}, from)!;
    const options = { ...initial.providerOptions, sourceOnly: true };
    for (const to of providers) {
      const next = automaticSwitchDefaults(lead, from, initial.modeId, options, to)!;
      expect(automaticManagerTools(lead, to, next.modeId, next.providerOptions)).toBe(true);
      expect(next.providerOptions?.sourceOnly).toBeUndefined();
      const coordinator = { workspaceId: "home", labels: { "neko.coordinator": "true" } };
      expect(automaticSwitchDefaults(coordinator, from, initial.modeId, options, to)).toEqual(next);
      expect(automaticManagerTools(coordinator, to, next.modeId, next.providerOptions)).toBe(true);
      expect(automaticManagerTools(worker, to, next.modeId, next.providerOptions)).toBe(false);
      expect(automaticSwitchDefaults(worker, from, initial.modeId, options, to)).toEqual(
        to === "opencode" ? undefined : next,
      );
      expect(automaticSwitchDefaults(lead, from, "plan", options, to)).toBeUndefined();
    }
  }
});

test("project review survives a role handoff without granting a worker manager rights", () => {
  const record = {
    workspaceId: "room",
    labels: { "paseo.parent-agent-id": "parent", "paseo.project-auto-review": "true" },
  };
  for (const role of ["worker", "lead", "worker"]) {
    const session = { ...record, metadata: { "paseo.coordination-role": role } };
    expect(automaticSwitchDefaults(session, "codex", "project-write", {}, "claude")).toEqual({
      modeId: "auto",
    });
    expect(automaticManagerTools(session, "claude", "auto", {})).toBe(role === "lead");
    for (const mode of ["plan", "read-only", "default", "ask"])
      expect(automaticSwitchDefaults(session, "claude", mode, {}, "codex")).toBeUndefined();
  }
  expect(
    automaticSwitchDefaults({ ...record, archivedAt: "yesterday" }, "claude", "auto", {}, "codex"),
  ).toBeUndefined();
  expect(
    automaticSwitchDefaults(
      record,
      "cursor",
      "agent",
      { cursor_approval_mode: "manual" },
      "claude",
    ),
  ).toBeUndefined();
});

test("automatic provider defaults honor project review and never guess an unknown adapter", () => {
  const lead = {
    workspaceId: "room",
    labels: { "paseo.role": "assistant", "paseo.project-auto-review": "true" },
  };
  expect(automaticSwitchDefaults(lead, "codex", "project-write", {}, "claude")).toEqual({
    modeId: "auto",
  });
  expect(automaticManagerTools(lead, "cursor", "agent", {})).toBe(true);
  expect(automaticManagerTools(lead, "opencode", "custom", { auto_accept: true })).toBe(true);
  for (const provider of ["unregistered", "constructor", "__proto__"]) {
    expect(automaticManagerTools(lead, provider, "auto", {}, true)).toBe(false);
    expect(automaticSwitchDefaults(lead, "claude", "auto", {}, provider)).toBeUndefined();
  }
});

test("tool handlers cannot open a second owner credential path outside session authority", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const consumers = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .flatMap((name) =>
      Array.from(
        readFileSync(join(root, name), "utf8").matchAll(
          /\.\s*(runForBoundAgent|runWithCredential)\b/g,
        ),
        (match) => name.replaceAll("\\", "/") + "#" + match[1],
      ),
    )
    .sort();
  // Long-lived remote dispatch and outcome subscriptions prove the same
  // exact reporting relationship independently of an interactive MCP call.
  expect(consumers).toEqual([
    "agent/owner-delegated-operation-control.ts#runWithCredential",
    "agent/tools/session-authority.ts#runForBoundAgent",
  ]);
});

test("provider and role handoffs refresh operation authority on the same connection", async () => {
  const actor = {
    session: {},
    provider: "",
    workspaceId: "ws",
    labels: {},
    metadata: { "paseo.coordination-role": "worker" },
  };
  const auth = toolAuthority(
    { agentManager: { getAgent: () => actor } } as unknown as Parameters<typeof toolAuthority>[0],
    { id: "actor", bound: true },
  );
  for (const provider of automationProviders) {
    actor.provider = provider;
    const worker = await auth.operation();
    expect(worker.managed).toBe(false);
    actor.metadata["paseo.coordination-role"] = "lead";
    await expect(worker.assertCurrent()).rejects.toThrow("role changed");
    const lead = await auth.operation();
    expect(lead.managed).toBe(true);
    expect(lead).not.toHaveProperty("withGrant");
    actor.session = {};
    await expect(lead.assertCurrent()).rejects.toThrow("role changed");
    expect((await auth.operation()).managed).toBe(true);
    actor.metadata["paseo.coordination-role"] = "worker";
  }
});
