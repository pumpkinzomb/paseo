import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { PROJECT_LEAD_LINKS_KEY } from "@getpaseo/protocol/project-lead-links";
import { AgentManager } from "./agent-manager.js";
import { AgentStorage, parseStoredAgentRecord } from "./agent-storage.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { planProjectLeadLink } from "./project-lead-links.js";

function lead(id: string, targets: string[] = []) {
  return parseStoredAgentRecord({
    id,
    cwd: `/fixture/${id}`,
    workspaceId: `workspace-${id}`,
    provider: "codex",
    title: id,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    labels: { "paseo.role": "assistant" },
    metadata: targets.length ? { [PROJECT_LEAD_LINKS_KEY]: targets } : {},
    lastStatus: "idle",
  });
}

test("linking allows deeper independent leads but prevents multiple parents and cycles", () => {
  const a = lead("a", ["b"]);
  const b = lead("b");
  const c = lead("c");
  const worker = {
    ...lead("worker"),
    labels: { "paseo.role": "assistant", "paseo.parent-agent-id": "b" },
  };
  const records = [a, b, c, worker];
  const link = (projectLeadId: string) => ({ projectLeadId, linked: true });
  expect(planProjectLeadLink(worker, records, link("c"))).toEqual(["c"]);
  expect(planProjectLeadLink(a, records, link("c"))).toEqual(["b", "c"]);
  expect(planProjectLeadLink(a, records, link("b"))).toEqual(["b"]);
  expect(() => planProjectLeadLink(a, records, link("worker"))).toThrow("independent");
  expect(() => planProjectLeadLink(a, records, link("missing"))).toThrow("independent");
  expect(() => planProjectLeadLink(a, records, link("a"))).toThrow("itself");
  expect(() => planProjectLeadLink(c, records, link("b"))).toThrow("different coordinator");
  expect(planProjectLeadLink(b, records, link("c"))).toEqual(["c"]);
  expect(planProjectLeadLink(c, records, link("a"))).toEqual(["a"]);
  const chain = [a, lead("b", ["c"]), c];
  expect(() => planProjectLeadLink(c, chain, link("a"))).toThrow("cycle");
  expect(() => planProjectLeadLink(b, chain, link("a"))).toThrow("cycle");
  expect(planProjectLeadLink(a, [a, c], { projectLeadId: "b", linked: false })).toEqual([]);
});

test("owner links persist, do not mutate company or worker records, and are not plugin-writable", async () => {
  const temp = mkdtempSync(join(tmpdir(), "paseo-project-lead-links-"));
  const logger = createTestLogger();
  const options = { clients: {}, logger };
  const storage = new AgentStorage(temp, logger);
  try {
    const company = lead("company");
    const worker = { ...lead("worker"), labels: { "paseo.parent-agent-id": "company" } };
    await Promise.all([lead("coord"), company, worker].map((record) => storage.upsert(record)));
    const manager = new AgentManager({ ...options, registry: storage });
    const change = { projectLeadId: "company", linked: true };
    await expect(manager.changeProjectLeadLink("coord", change, () => false)).rejects.toThrow(
      "authorization",
    );
    await expect(
      manager.setMetadata("coord", { [PROJECT_LEAD_LINKS_KEY]: ["company"] }),
    ).rejects.toThrow("owner");
    await manager.changeProjectLeadLink("coord", change, () => true);
    const reopenedStorage = new AgentStorage(temp, logger);
    const reopenedManager = new AgentManager({ ...options, registry: reopenedStorage });
    expect(await reopenedManager.listLinkedProjectLeads("coord")).toEqual([
      { agentId: "company", workspaceId: "workspace-company", title: "company", status: "idle" },
    ]);
    expect(await reopenedStorage.get("company")).toEqual(company);
    expect(await reopenedStorage.get("worker")).toEqual(worker);
    await reopenedManager.changeProjectLeadLink("coord", { ...change, linked: false }, () => true);
    expect(await reopenedManager.listLinkedProjectLeads("coord")).toEqual([]);
    expect(await reopenedStorage.get("company")).toEqual(company);
    expect(await reopenedStorage.get("worker")).toEqual(worker);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
