import { describe, it, expect } from "vitest";
import {
  decidePipelineRole,
  pipelineEvidence,
  selectPipelineModel,
  resolvePipelineRoute,
  reserveConsultation,
} from "./model-pipeline.js";
import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
const profile: AgentProfile = {
  id: "sol",
  name: "Sol",
  provider: "codex",
  model: "gpt-6.2-sol",
  pipelineRoles: ["advisor", "worker"],
  thinkingOptionId: "medium",
  modeId: "full-access",
  systemPrompt: "old",
  options: { fast_mode: true },
};
const input = { profiles: [profile], provider: "pipeline/advisor" };
describe("pipeline", () => {
  it("does not rewrite a direct selection", () =>
    expect(resolvePipelineRoute({ ...input, provider: "claude/sonnet" })).toBeNull());
  it("takes model and effort without transplanting access, flags or persona", () => {
    const route = resolvePipelineRoute(input);
    expect(route).toMatchObject({ model: profile.model, provider: "codex", taskKind: "read-only" });
    expect(route?.settings).toEqual({
      thinkingOptionId: "medium",
      systemPrompt: expect.stringContaining("second opinion"),
    });
    expect(resolvePipelineRoute({ ...input, provider: "pipeline/worker" })?.taskKind).toBe(
      "development",
    );
  });
  it("rejects conflicting instructions, absent and ambiguous profiles", () => {
    for (const profiles of [[], [profile, profile], [{ ...profile, model: "" }]])
      expect(() => resolvePipelineRoute({ ...input, profiles })).toThrow();
    expect(() => resolvePipelineRoute({ ...input, taskKind: "development" })).toThrow();
    expect(() => resolvePipelineRoute({ ...input, provider: "pipeline/unknown" })).toThrow();
  });
  it.each(["codex", "claude", "cursor", "opencode"])(
    "uses %s for unset roles without borrowing other provider models",
    (provider) => {
      const models = ["haiku", "sonnet", "opus"].map((id) => ({ provider, id, label: id }));
      for (const [role, id] of Object.entries({
        explorer: "haiku",
        worker: "sonnet",
        advisor: "opus",
        reviewer: "opus",
      })) {
        const route = resolvePipelineRoute({
          profiles: [],
          provider: "pipeline/" + role,
          callerProvider: provider,
        })!;
        expect(route.automatic).toBe(true);
        expect(selectPipelineModel(route, models).model).toBe(id);
        expect(() =>
          selectPipelineModel(route, [{ provider: "unrelated", id, label: id }]),
        ).toThrow();
      }
    },
  );
  it("honors explicit assignments and defaults only missing roles", () => {
    const route = { ...input, callerProvider: "claude" };
    expect(resolvePipelineRoute(route)).toMatchObject({
      provider: "codex",
      automatic: false,
      model: profile.model,
    });
    expect(resolvePipelineRoute({ ...route, provider: "pipeline/explorer" })).toMatchObject({
      provider: "claude",
      automatic: true,
    });
    for (const profiles of [[profile, profile], [{ ...profile, model: "" }]])
      expect(() => resolvePipelineRoute({ ...route, profiles })).toThrow();
  });
  it("bounds recursion while allowing a worker to consult", () => {
    expect(() => resolvePipelineRoute({ ...input, parentRole: "advisor" })).toThrow();
    expect(() =>
      resolvePipelineRoute({ ...input, parentRole: "worker", provider: "pipeline/worker" }),
    ).toThrow();
    expect(resolvePipelineRoute({ ...input, parentRole: "worker" })?.role).toBe("advisor");
  });
  it("limits new advisors per live parent turn", () => {
    const parent = {};
    reserveConsultation(parent, "a");
    reserveConsultation(parent, "a");
    expect(() => reserveConsultation(parent, "a")).toThrow();
    reserveConsultation(parent, "b");
    reserveConsultation({}, "a");
  });
});

describe("adaptive pipeline", () => {
  it("keeps small work local, consults on repeated failure and gates independent review", () => {
    expect(decidePipelineRole({ stage: "explore", scope: "small" }, 0)).toBeNull();
    expect(decidePipelineRole({ stage: "implement", scope: "broad" }, 0)).toBe("worker");
    expect(decidePipelineRole({ stage: "explore", scope: "broad" }, 0)).toBe("explorer");
    expect(decidePipelineRole({ stage: "design", scope: "complex" }, 0)).toBe("advisor");
    expect(decidePipelineRole({ stage: "implement", scope: "small" }, 2)).toBe("advisor");
    expect(
      decidePipelineRole(
        { stage: "verify", scope: "small", changedLines: 149, changedFiles: 3 },
        0,
      ),
    ).toBeNull();
    for (const signal of [{ highRisk: true }, { changedLines: 150 }, { changedFiles: 4 }])
      expect(decidePipelineRole({ stage: "verify", scope: "small", ...signal }, 0)).toBe(
        "reviewer",
      );
  });
  it("aggregates only outcomes from the active question without forwarding tool content", () => {
    const failed = {
      type: "tool_call",
      status: "failed",
      name: "shell",
      error: "private",
      callId: "one",
      detail: { type: "unknown", input: "private", output: "private" },
    } as const;
    expect(
      pipelineEvidence([
        { ...failed, callId: "prior" },
        { type: "user_message", text: "private" },
        failed,
        failed,
        { ...failed, callId: "two" },
      ]),
    ).toEqual({ completed: 0, failed: 2, files: 0, outcomes: "other failed, other failed" });
  });
  it("counts distinct edits and unsuccessful shell exits without returning paths", () => {
    const edit = {
      type: "tool_call",
      status: "completed",
      error: null,
      callId: "e",
      name: "edit",
      detail: { type: "edit", filePath: "private" },
    } as const;
    const result = pipelineEvidence([
      edit,
      { ...edit, callId: "e2" },
      { ...edit, callId: "s", detail: { type: "shell", command: "private", exitCode: 1 } },
    ]);
    expect(result).toEqual({
      completed: 2,
      failed: 1,
      files: 1,
      outcomes: "edit completed, edit completed, shell failed",
    });
  });
  it("follows new catalogs only on automatic roles and selects supported effort", () => {
    const profiles: AgentProfile[] = [{ ...profile, pipelineAutoRoles: ["advisor", "worker"] }];
    const auto = resolvePipelineRoute({ ...input, profiles })!;
    const model = {
      provider: "codex",
      id: "v1",
      label: "Astra",
      thinkingOptions: [{ id: "high", label: "High" }],
    };
    const other = { provider: "codex", id: "sol", label: "Sol", isDefault: true };
    const models = [
      other,
      { ...model, legacy: true },
      { ...model, id: "hidden", isSelectable: false },
      { ...model, id: "v2" },
    ];
    expect(selectPipelineModel(auto, models)).toMatchObject({
      model: "v2",
      settings: { thinkingOptionId: "high" },
    });
    const fallback = selectPipelineModel(auto, [other]);
    expect(fallback.model).toBe("sol");
    expect(fallback.settings).not.toHaveProperty("thinkingOptionId");
    expect(
      selectPipelineModel(
        resolvePipelineRoute({ ...input, profiles, provider: "pipeline/worker" })!,
        models,
      ).model,
    ).toBe("sol");
    const worker = resolvePipelineRoute({ ...input, profiles, provider: "pipeline/worker" })!;
    const options = [
      {
        ...other,
        thinkingOptions: [
          { id: "high", label: "High" },
          { id: "medium", label: "Medium" },
        ],
      },
    ];
    expect(
      selectPipelineModel(worker, options, { stage: "implement", scope: "complex" }).settings
        .thinkingOptionId,
    ).toBe("high");
    expect(
      selectPipelineModel(worker, options, { stage: "implement", scope: "broad" }).settings
        .thinkingOptionId,
    ).toBe("medium");
    expect(() => selectPipelineModel(resolvePipelineRoute(input)!, models)).toThrow("pinned");
    expect(() => selectPipelineModel(auto, [{ ...model, provider: "claude" }])).toThrow(
      "No current",
    );
    expect(() => selectPipelineModel(auto, [{ ...model, legacy: true }])).toThrow("No current");
  });
});
