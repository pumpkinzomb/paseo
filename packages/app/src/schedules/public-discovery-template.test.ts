import { expect, test } from "vitest";
import { getPublicDiscoveryInputError, publicDiscoveryTemplate } from "./public-discovery-template";

test("public research requires a goal, bounded evidence, and a quiet result", () => {
  expect(publicDiscoveryTemplate).toContain("Do not run if the goal");
  expect(publicDiscoveryTemplate).toContain("at most three searches");
  expect(publicDiscoveryTemplate).toContain("direct source URL");
  expect(publicDiscoveryTemplate).toContain("No actionable change");
  expect(publicDiscoveryTemplate).toContain("Do not send messages");
});


test("a template cannot run until the owner supplies a goal and an actionable outcome", () => {
  expect(getPublicDiscoveryInputError(publicDiscoveryTemplate)).not.toBeNull();
  const configured = publicDiscoveryTemplate
    .replace("[replace with one current project goal]", "Find mentorship for independent studios")
    .replace("[replace with what would change your next action]", "Applications are open to small local teams");
  expect(getPublicDiscoveryInputError(configured)).toBeNull();
  expect(getPublicDiscoveryInputError("A completely unrelated user schedule")).toBeNull();
});
