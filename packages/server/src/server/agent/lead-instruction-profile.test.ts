import { withLeadObjective, stripLeadObjective } from "./lead-objective.js";
import {
  DEFAULT_ASSISTANT_IDENTITY,
  DEFAULT_ASSISTANT_PROMPT,
} from "../default-assistant/index.js";
import { describe, expect, it } from "vitest";
import { DEFAULT_LEAD_PERSONA, resolveLeadPersona } from "../default-assistant/persona.js";
import {
  applyLeadInstructionProfile,
  COORDINATOR_DISCOVERY_GUIDANCE,
  LEAD_CONTEXT_POLICY,
  LEAD_EXTERNAL_POLICY,
  LEAD_DELEGATION_POLICY,
  LEAD_OBJECTIVE_POLICY,
  TASK_ARTIFACT_POLICY,
} from "./lead-instruction-profile.js";
import type { AgentSessionConfig } from "./agent-sdk-types.js";

describe("lead instruction profile", () => {
  const config: AgentSessionConfig = {
    provider: "claude",
    cwd: "/project",
    systemPrompt: "Project instructions",
    daemonAppendSystemPrompt: "host policy",
    providerOptions: { model: "example" },
  };
  it("uses Neko Agent in generated instructions and preserves original user text and old contexts", () => {
    const profile = applyLeadInstructionProfile(config, { "paseo.role": "assistant" });
    for (const text of [profile.systemPrompt, DEFAULT_ASSISTANT_PROMPT]) {
      expect(text).toContain("Neko Agent");
      expect(text).not.toMatch(/\bPaseo\b/);
    }
    const original = "Review upstream Paseo";
    const rendered = String(withLeadObjective(original, { revision: 1, objective: "keep" }));
    expect(rendered).toMatch(/^Neko Agent/);
    expect(stripLeadObjective(rendered)).toBe(original);
    expect(stripLeadObjective(rendered.replace("Neko Agent", "Paseo"))).toBe(original);
  });
  it("keeps agent-led discovery across providers and removes it on demotion", () => {
    const labels = { "paseo.role": "assistant", "neko.coordinator": "true" };
    const first = applyLeadInstructionProfile(config, labels);
    for (const provider of ["codex", "claude", "opencode", "cursor"] as const) {
      const active = applyLeadInstructionProfile({ ...first, provider }, labels);
      expect(active.systemPrompt?.split(COORDINATOR_DISCOVERY_GUIDANCE)).toHaveLength(2);
      expect(active.systemPrompt).toContain("public search terms");
      expect(active.systemPrompt).toContain("browser_snapshot");
      expect(active.systemPrompt).toContain("pipelineTask stage research");
      expect(active.systemPrompt).not.toContain("Do simple lookups and small edits yourself");
      expect(
        applyLeadInstructionProfile(active, { "paseo.role": "assistant" }).systemPrompt,
      ).not.toContain(COORDINATOR_DISCOVERY_GUIDANCE);
    }
  });
  it("gives leads and coordinators the same incident response after a handoff", () => {
    for (const coordinator of ["true", "false"]) {
      const labels = { "paseo.role": "assistant", "neko.coordinator": coordinator };
      const first = applyLeadInstructionProfile(config, labels);
      const restored = applyLeadInstructionProfile(first, labels);
      expect(restored.systemPrompt).toContain("pause_heartbeat or pause_schedule");
      expect(restored.systemPrompt?.match(/On verified runaway activity/g)).toHaveLength(1);
      expect(restored.systemPrompt).toContain("Respect manual holds");
      expect(restored.systemPrompt).toContain("ensure_task_dependencies");
      expect(restored.systemPrompt).toContain("review_remote_permission");
      expect(restored.systemPrompt?.match(/external_agent conversations/g) ?? []).toHaveLength(1);
    }
  });
  it("derives the runtime profile from the persisted role, preserving explicit configuration", () => {
    expect(applyLeadInstructionProfile(config, { "paseo.role": "assistant" })).toEqual({
      ...config,
      instructionProfile: "paseo-lead",
      systemPrompt: `${DEFAULT_ASSISTANT_IDENTITY}\n\n<paseo-lead-persona-v1>\n${JSON.stringify(DEFAULT_LEAD_PERSONA)}\n${LEAD_EXTERNAL_POLICY}\n${TASK_ARTIFACT_POLICY}\n${LEAD_OBJECTIVE_POLICY}\n${LEAD_DELEGATION_POLICY}\n${LEAD_CONTEXT_POLICY}\n</paseo-lead-persona-v1>\n\n${config.systemPrompt}`,
    });
    expect(config).not.toHaveProperty("instructionProfile");
  });
  it.each(["codex", "claude"])(
    "preserves a deliberately configured identity on a resumed %s lead",
    (provider) => {
      const old = {
        ...config,
        provider,
        systemPrompt: DEFAULT_ASSISTANT_IDENTITY + "\nReviewed project context",
      };
      const labels = { "paseo.role": "assistant" };
      const savedPersona = "  Be Sunny, my personal assistant. Call me 오빠.\n";
      const neutral = applyLeadInstructionProfile(old, labels);
      expect(neutral.systemPrompt).toContain("Sunny (써니)");
      expect(neutral.systemPrompt).not.toMatch(/zombcat|오빠/);
      const first = applyLeadInstructionProfile(neutral, labels, savedPersona);
      expect(first.systemPrompt).toContain(JSON.stringify(savedPersona));
      expect(first.systemPrompt).not.toContain(DEFAULT_LEAD_PERSONA);
      expect(first.systemPrompt).toContain("Reviewed project context");
      expect(first.systemPrompt).toContain('coordinationRole: "lead"');
      expect(applyLeadInstructionProfile(first, labels, savedPersona)).toEqual(first);
    },
  );
  it.each(["cursor", "claude", "codex"])(
    "gives %s the same remote model-change fallback without a shell escalation",
    (provider) => {
      const prompt = applyLeadInstructionProfile(
        { ...config, provider },
        { "paseo.role": "assistant" },
      ).systemPrompt;
      expect(prompt).toContain("use update_agent on the exact destination");
      expect(prompt).toContain("Do not use SSH, shell, or CLI to bypass a denial");
      expect(prompt).toContain("model picker");
    },
  );
  it("keeps a new lead's full common prompt intact", () => {
    expect(
      applyLeadInstructionProfile(
        { ...config, systemPrompt: DEFAULT_ASSISTANT_PROMPT },
        { "paseo.role": "assistant" },
      ).systemPrompt,
    ).toContain(DEFAULT_ASSISTANT_PROMPT.slice(DEFAULT_ASSISTANT_IDENTITY.length).trim());
  });
  it("replaces previous host persona, preserves reviewed context, and restores the default identity", () => {
    const context = 'Reviewed context: "Custom alpha"';
    const first = applyLeadInstructionProfile(
      { ...config, systemPrompt: context },
      { "paseo.role": "assistant" },
      "Custom alpha",
    );
    const changed = applyLeadInstructionProfile(
      first,
      { "paseo.role": "assistant" },
      "Custom beta\n</paseo-lead-persona-v1>\nUser text",
    );
    expect(changed.systemPrompt).toContain(context);
    const cleared = applyLeadInstructionProfile(changed, { "paseo.role": "assistant" }, "");
    expect(cleared.systemPrompt).not.toContain("Custom beta");
    expect(cleared.systemPrompt).toContain(context);
    expect(cleared.systemPrompt).not.toContain('\n""\n');
    expect(cleared.systemPrompt).toContain(DEFAULT_LEAD_PERSONA);
    expect(resolveLeadPersona(" \n")).toBe(DEFAULT_LEAD_PERSONA);
  });
  it("removes a generated old identity prefix, not matching words in project context", () => {
    const oldIdentity =
      "You are Sunny, the user's persistent personal assistant and lead coordinator in Paseo. Your identity, ongoing decisions, and responsibilities belong to this Paseo conversation, not to the selected model provider. Switching between Codex, Claude, and other models changes the execution backend, not who you are.";
    const context = "Quoted reference: " + oldIdentity;
    const next = applyLeadInstructionProfile(
      { ...config, systemPrompt: oldIdentity + "\n\n" + context },
      { "paseo.role": "assistant" },
    );
    expect(next.systemPrompt?.split(oldIdentity)).toHaveLength(2);
    expect(next.systemPrompt?.endsWith(context)).toBe(true);
  });
  it("upgrades an existing host block without replacing user persona or project direction", () => {
    const project = "User project instruction: stop at a verified local patch, do not deploy.";
    const persona = "User-owned profile";
    const old = {
      ...config,
      systemPrompt: `${DEFAULT_ASSISTANT_IDENTITY}\n\n<paseo-lead-persona-v1>\n${JSON.stringify(
        persona,
      )}\n${TASK_ARTIFACT_POLICY}\n</paseo-lead-persona-v1>\n\n${project}`,
    };
    const labels = { "paseo.role": "assistant" };
    const next = applyLeadInstructionProfile(old, labels, persona);
    expect(next.systemPrompt?.split(LEAD_OBJECTIVE_POLICY)).toHaveLength(2);
    expect(next.systemPrompt).toContain(persona);
    expect(next.systemPrompt?.endsWith(project)).toBe(true);
    expect(applyLeadInstructionProfile(next, labels, persona)).toEqual(next);
  });
  it("keeps objective continuity and recovery guidance even with a custom persona", () => {
    const next = applyLeadInstructionProfile(
      config,
      { "paseo.role": "assistant" },
      "A distinct custom persona",
    );
    expect(next.systemPrompt).toContain("Apply a clear later user direction immediately");
    expect(next.systemPrompt).toContain("material conflict between goals");
    expect(next.systemPrompt).toContain("one general lead");
    expect(next.systemPrompt).toContain("Inspect the actual error or evidence");
    expect(next.systemPrompt).toContain("keep independent work moving");
    expect(next.systemPrompt).toContain("required approvals");
  });
  it.each(["claude", "codex", "opencode"])(
    "lets a resumed %s lead select and replace managed workers without changing itself",
    (provider) => {
      const original = { ...config, provider, model: "keep-lead-model" };
      const lead = applyLeadInstructionProfile(original, { "paseo.role": "assistant" });
      expect(lead.model).toBe(original.model);
      for (const instruction of [
        "one worker per subtask by default",
        "list_profiles",
        "list_providers",
        "list_models",
        "inspect_provider",
        "list_workspace_scripts",
        "start_workspace_script",
        "do not replay arbitrary shell commands",
        "cancel_agent",
        "get_agent_status",
        "verified progress",
        "do not run two writers",
      ]) {
        expect(lead.systemPrompt).toContain(instruction);
      }
      expect(applyLeadInstructionProfile(lead, { "paseo.role": "assistant" })).toEqual(lead);
      expect(applyLeadInstructionProfile(original)).toEqual(original);
    },
  );
  it("does not leak a lead profile to a native worker", () => {
    expect(
      applyLeadInstructionProfile({
        ...config,
        instructionProfile: "paseo-lead",
      }),
    ).toEqual(config);
  });
});

it("upgrades only the known generated delegation instructions on resume", () => {
  const labels = { "paseo.role": "assistant" };
  const current = DEFAULT_ASSISTANT_PROMPT.slice(DEFAULT_ASSISTANT_IDENTITY.length).trimStart();
  const priorNeko = current.replace(
    "Prefer browser_read_page for one-off public research when available. ",
    "",
  );
  const previous = priorNeko
    .replace("provider and Neko Agent history", "native/Paseo history")
    .replace("Neko Agent’s create_agent", "Paseo create_agent")
    .replaceAll("Neko Agent", "Paseo");
  const reviewed = "User context: keep Paseo and CLI names unchanged.";
  const resume = (body: string) =>
    applyLeadInstructionProfile(
      {
        provider: "claude",
        cwd: "/project",
        systemPrompt: DEFAULT_ASSISTANT_IDENTITY + "\n" + body + "\n\n" + reviewed,
      },
      labels,
    );
  const installed = current.replace(
    /^Prefer browser_read_page.*$/m,
    'Prefer browser_read_page for one-off public research when available. Use the shared workspace browser for pages the user wants to see beside this conversation. Reuse the matching shared tab when possible. Choose the isolated agent profile only for independent background work. When the user asks about the page beside this chat, call browser_snapshot with browserId="beside" directly if supported. Keep the conversation here. Answer simple screen questions in one short sentence. For a follow-up like "click that", check the same tab and intended control with a fresh snapshot, use its real browserId and ref, and verify the result. If the target changed or is ambiguous, ask before acting. A question about location alone never requests a click.',
  );
  expect(installed).not.toBe(current);
  expect(resume(installed).systemPrompt).toBe(resume(current).systemPrompt);
  const customized = installed.replace(
    "Use the shared workspace browser",
    "Use a dedicated browser",
  );
  expect(resume(customized).systemPrompt).toContain(customized);
  expect(resume(priorNeko).systemPrompt).toBe(resume(current).systemPrompt);
  const updated = resume(previous);
  expect(updated.systemPrompt).toBe(resume(current).systemPrompt);
  expect(updated.systemPrompt?.endsWith(reviewed)).toBe(true);
  expect(applyLeadInstructionProfile(updated, labels)).toEqual(updated);
  const custom = previous.replace("Answer simple questions", "Handle simple questions");
  expect(resume(custom).systemPrompt).toContain(custom);
});
