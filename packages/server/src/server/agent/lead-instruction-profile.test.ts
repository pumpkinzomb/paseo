import {
  DEFAULT_ASSISTANT_IDENTITY,
  DEFAULT_ASSISTANT_PERSONA,
  DEFAULT_ASSISTANT_PROMPT,
} from "../default-assistant/index.js";
import { describe, expect, it } from "vitest";
import {
  LEGACY_DEFAULT_ASSISTANT_PERSONA,
  PREVIOUS_DEFAULT_ASSISTANT_PERSONA,
  resolveLeadPersona,
} from "../default-assistant/persona.js";
import {
  applyLeadInstructionProfile,
  LEAD_CONTEXT_POLICY,
  LEAD_DELEGATION_POLICY,
  LEAD_OBJECTIVE_POLICY,
  TASK_ARTIFACT_POLICY,
} from "./lead-instruction-profile.js";
import type { AgentSessionConfig } from "./agent-sdk-types.js";

describe("lead instruction profile", () => {
  const config: AgentSessionConfig = {
    provider: "claude",
    cwd: "/project",
    systemPrompt: "Sunny identity",
    daemonAppendSystemPrompt: "host policy",
    providerOptions: { model: "example" },
  };
  it("derives the runtime profile from the persisted role, preserving explicit configuration", () => {
    expect(applyLeadInstructionProfile(config, { "paseo.role": "assistant" })).toEqual({
      ...config,
      instructionProfile: "paseo-lead",
      systemPrompt: `${DEFAULT_ASSISTANT_IDENTITY}\n\n<paseo-lead-persona-v1>\n${JSON.stringify(DEFAULT_ASSISTANT_PERSONA)}\n${TASK_ARTIFACT_POLICY}\n${LEAD_OBJECTIVE_POLICY}\n${LEAD_DELEGATION_POLICY}\n${LEAD_CONTEXT_POLICY}\n</paseo-lead-persona-v1>\n\n${config.systemPrompt}`,
    });
    expect(config).not.toHaveProperty("instructionProfile");
  });
  it.each(["codex", "claude"])(
    "adds the user's persona to existing %s leads exactly once",
    (provider) => {
      const old = {
        ...config,
        provider,
        systemPrompt: DEFAULT_ASSISTANT_IDENTITY + "\nReviewed project context",
      };
      const first = applyLeadInstructionProfile(old, { "paseo.role": "assistant" });
      expect(first.systemPrompt).toContain(JSON.stringify(DEFAULT_ASSISTANT_PERSONA));
      expect(first.systemPrompt).toContain("affectionate younger-sister-like");
      expect(first.systemPrompt).toContain("오빠");
      expect(first.systemPrompt).toContain("single best recommendation");
      expect(first.systemPrompt).toContain("Reviewed project context");
      expect(applyLeadInstructionProfile(first, { "paseo.role": "assistant" })).toEqual(first);
    },
  );
  it("keeps natural touch response guidance in the shared lead persona", () => {
    for (const provider of ["codex", "claude"]) {
      const next = applyLeadInstructionProfile(
        { ...config, provider },
        { "paseo.role": "assistant" },
      );
      expect(next.systemPrompt).toContain("friendly nonverbal interaction");
      expect(next.systemPrompt).toContain("technical event or delivery details");
      expect(next.systemPrompt).toContain("Do not turn every touch into a question");
    }
    expect(resolveLeadPersona("My custom persona")).toBe("My custom persona");
    const custom = applyLeadInstructionProfile(
      config,
      { "paseo.role": "assistant" },
      "My custom persona",
    );
    expect(custom.systemPrompt).toContain(JSON.stringify("My custom persona"));
    expect(custom.systemPrompt).not.toContain("friendly nonverbal interaction");
  });
  it("keeps a new lead's full common prompt intact", () => {
    expect(
      applyLeadInstructionProfile(
        { ...config, systemPrompt: DEFAULT_ASSISTANT_PROMPT },
        { "paseo.role": "assistant" },
      ).systemPrompt,
    ).toContain(DEFAULT_ASSISTANT_PROMPT.slice(DEFAULT_ASSISTANT_IDENTITY.length).trim());
  });
  it("migrates exact historical defaults without overwriting custom persona text", () => {
    for (const previous of [LEGACY_DEFAULT_ASSISTANT_PERSONA, PREVIOUS_DEFAULT_ASSISTANT_PERSONA]) {
      expect(resolveLeadPersona(previous)).toBe(DEFAULT_ASSISTANT_PERSONA);
      for (const custom of [previous + "\nMy custom addition", " " + previous, previous + " "])
        expect(resolveLeadPersona(custom)).toBe(custom);
    }
    expect(resolveLeadPersona(" \n")).toBe(DEFAULT_ASSISTANT_PERSONA);
    expect(DEFAULT_ASSISTANT_PERSONA).toContain("content, tone and activity of this conversation");
    expect(DEFAULT_ASSISTANT_PERSONA).not.toContain("헤헤");
  });
  it("strips the longest previous raw default before its shared base", () => {
    const previous = {
      ...config,
      systemPrompt:
        DEFAULT_ASSISTANT_IDENTITY +
        "\n" +
        PREVIOUS_DEFAULT_ASSISTANT_PERSONA +
        "\nReviewed context",
    };
    const next = applyLeadInstructionProfile(
      previous,
      { "paseo.role": "assistant" },
      "Custom replacement",
    );
    expect(next.systemPrompt).toBe(
      DEFAULT_ASSISTANT_IDENTITY +
        "\n\n<paseo-lead-persona-v1>\n" +
        JSON.stringify("Custom replacement") +
        "\n" +
        TASK_ARTIFACT_POLICY +
        "\n" +
        LEAD_OBJECTIVE_POLICY +
        "\n" +
        LEAD_DELEGATION_POLICY +
        "\n" +
        LEAD_CONTEXT_POLICY +
        "\n</paseo-lead-persona-v1>\n\nReviewed context",
    );
    expect(
      applyLeadInstructionProfile(next, { "paseo.role": "assistant" }, "Custom replacement"),
    ).toEqual(next);
  });
  it("replaces previous host persona, preserves reviewed context, and resets to default", () => {
    const context = "Reviewed context: " + JSON.stringify(DEFAULT_ASSISTANT_PERSONA);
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
    expect(changed.systemPrompt).not.toContain("Custom alpha");
    expect(changed.systemPrompt).toContain(context);
    expect(
      applyLeadInstructionProfile(changed, { "paseo.role": "assistant" }, "").systemPrompt,
    ).not.toContain("Custom beta");
    expect(
      applyLeadInstructionProfile(changed, { "paseo.role": "assistant" }, "").systemPrompt,
    ).toContain(JSON.stringify(DEFAULT_ASSISTANT_PERSONA));
  });
  it("upgrades only the known old persona prefix", () => {
    const old = {
      ...config,
      systemPrompt:
        DEFAULT_ASSISTANT_IDENTITY + "\n" + DEFAULT_ASSISTANT_PERSONA + "\nProject context",
    };
    const next = applyLeadInstructionProfile(old, { "paseo.role": "assistant" }, "User edit");
    expect(next.systemPrompt).not.toContain("affectionate younger-sister-like");
    expect(next.systemPrompt).toContain("Project context");
    expect(next.systemPrompt).toContain("User edit");
  });
  it("upgrades only the exact previous default and raw prefix, retaining user context", () => {
    expect(resolveLeadPersona(LEGACY_DEFAULT_ASSISTANT_PERSONA)).toBe(DEFAULT_ASSISTANT_PERSONA);
    const custom = LEGACY_DEFAULT_ASSISTANT_PERSONA + "\nMy custom addition";
    expect(resolveLeadPersona(custom)).toBe(custom);
    const old = {
      ...config,
      systemPrompt:
        DEFAULT_ASSISTANT_IDENTITY + "\n" + LEGACY_DEFAULT_ASSISTANT_PERSONA + "\nProject context",
    };
    const next = applyLeadInstructionProfile(old, { "paseo.role": "assistant" }, "User edit");
    expect(next.systemPrompt).not.toContain(LEGACY_DEFAULT_ASSISTANT_PERSONA);
    expect(next.systemPrompt?.split("Project context")).toHaveLength(2);
    expect(applyLeadInstructionProfile(next, { "paseo.role": "assistant" }, "User edit")).toEqual(
      next,
    );
    expect(next.systemPrompt).toContain("Project context");
    expect(next.systemPrompt).toContain("User edit");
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
