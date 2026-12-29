import { expect, it } from "vitest";
import { parseUsageAccountLocator } from "./stored-usage-account.js";
import path from "node:path";
const key = "account.organization";
const route = { store: "claude", path: path.resolve("fixture", ".credentials.json") };
it("keeps the verified Claude route and rejects mismatches, additional fields and provider confusion", () => {
  const input = { route, accountKey: key };
  expect(parseUsageAccountLocator("claude", "claude:" + key, input)?.input).toEqual(input);
  expect(parseUsageAccountLocator("codex", "codex:" + key, input)).toBeUndefined();
  for (const invalid of [
    { route },
    { ...input, accountKey: "other" },
    { ...input, extra: "unexpected" },
    { ...input, route: { store: "pi", path: route.path } },
    { ...input, route: { ...route, path: "relative" } },
  ]) {
    expect(parseUsageAccountLocator("claude", "claude:" + key, invalid)).toBeUndefined();
  }
});
