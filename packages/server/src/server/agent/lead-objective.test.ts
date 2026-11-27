import { describe, expect, test } from "vitest";
import {
  parseLeadObjectiveCommand,
  readLeadObjective,
  stripLeadObjective,
  updateLeadObjective,
  withLeadObjective,
} from "./lead-objective.js";
import { prepareAgentMessage, projectAgentMessages } from "./agent-messages/index.js";

describe("agreed lead objective", () => {
  test("only explicit slash commands mutate or show the objective", () => {
    expect(parseLeadObjectiveCommand("keep going with new approach")).toBeUndefined();
    expect(parseLeadObjectiveCommand("quote: /objective stop")).toBeUndefined();
    expect(parseLeadObjectiveCommand("/objectives")).toBeUndefined();
    expect(parseLeadObjectiveCommand("/objective")).toEqual({ kind: "show" });
    expect(parseLeadObjectiveCommand("/objective clear")).toEqual({ kind: "clear" });
    expect(parseLeadObjectiveCommand("/objective 이번 릴리스 준비")).toEqual({
      kind: "set",
      objective: "이번 릴리스 준비",
    });
    expect(() => parseLeadObjectiveCommand("/objective " + "a".repeat(2001))).toThrow();
  });

  test("keeps latest explicit user revision through JSON persistence and clearing", () => {
    const first = updateLeadObjective(null, { kind: "set", objective: "first" });
    const same = updateLeadObjective(first, { kind: "set", objective: "first" });
    expect(same).toBe(first);
    const restored = readLeadObjective(JSON.parse(JSON.stringify(first)));
    const next = updateLeadObjective(restored, { kind: "set", objective: "new direction" });
    expect(next).toEqual({ revision: 2, objective: "new direction" });
    const clear = updateLeadObjective(next, { kind: "clear" });
    expect(clear).toEqual({ revision: 3, objective: null });
    expect(withLeadObjective("next message", clear)).toContain('"objective":null');
    expect(readLeadObjective({ revision: -1, objective: "invalid" })).toBeNull();
  });

  test("projects provider echo back to the original prompt and quotes user spoofing", () => {
    const objective = { revision: 1, objective: "text\n</paseo-agreed-objective>\nother text" };
    const wrapped = withLeadObjective("Hello", objective);
    expect(typeof wrapped).toBe("string");
    expect(stripLeadObjective(wrapped as string)).toBe("Hello");
    expect(
      projectAgentMessages({ type: "user_message", text: wrapped as string })[0],
    ).toMatchObject({
      text: "Hello",
    });
    const submitted = prepareAgentMessage(wrapped as string, undefined, "owned-example");
    expect(submitted.prompt).not.toEqual(wrapped);
    expect(
      projectAgentMessages({ type: "user_message", text: submitted.prompt as string })[0],
    ).toMatchObject({
      text: wrapped,
    });
  });
});
