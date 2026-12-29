import { it, expect } from "vitest";
import { updatePool, moveAccount, latestAccountAgent } from "./project-account-order";
const pool = { order: ["work", "home", "dev"], enabled: false };
it("reorders without changing membership, the switch or the previous snapshot", () => {
  const order = moveAccount(pool.order, "dev", 0);
  expect(updatePool(pool, pool, { order })).toEqual({
    order: ["dev", "work", "home"],
    enabled: false,
  });
  expect(pool.order[0]).toBe("work");
  expect(updatePool(pool, pool, { enabled: true }).order).toEqual(pool.order);
});
it("rejects stale, removed, duplicate and unregistered profiles", () => {
  for (const current of [
    undefined,
    { ...pool, enabled: true },
    { order: ["dev", "home", "work"], enabled: false },
  ])
    expect(() => updatePool(pool, current, { enabled: true })).toThrow();
  for (const order of [["dev", "home", "home"], ["unknown", "home", "dev"], ["dev"]])
    expect(() => updatePool(pool, pool, { order })).toThrow();
});
it("binds reports only to the latest matching live profile within the project", () => {
  const base = {
    provider: "codex",
    accountProfileId: "work",
    workspaceId: "w",
    updatedAt: new Date(10),
    id: "new",
  };
  const map = new Map([
    ["w", { projectId: "p" }],
    ["other", { projectId: "q" }],
  ]);
  const rest = [
    { ...base, provider: "claude" },
    { ...base, accountProfileId: "home" },
    { ...base, workspaceId: "other" },
    { ...base, archivedAt: new Date() },
  ];
  expect(latestAccountAgent(rest, map, "p", "codex", "work")).toBeUndefined();
  expect(
    latestAccountAgent(
      [...rest, base, { ...base, id: "old", updatedAt: new Date(1) }],
      map,
      "p",
      "codex",
      "work",
    ),
  ).toBe("new");
});
