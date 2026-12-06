import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { ProjectLeadReports } from "./project-lead-reports.js";
import type { AgentStorage } from "./agent-storage.js";
import type { WorkspaceRegistry } from "../workspace-registry.js";

test("outbox expiration, pruning and restart preserve truthful receipts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-report-mailbox-"));
  const file = join(directory, "reports.json");
  const day = 86_400_000;
  let now = Date.parse("2026-12-01T00:00:00Z");
  const agent = {
    id: "project",
    workspaceId: "workspace",
    labels: { "paseo.role": "assistant" },
  } as Awaited<ReturnType<AgentStorage["get"]>>;
  const workspace = { archivedAt: null } as Awaited<ReturnType<WorkspaceRegistry["get"]>>;
  const deps = {
    agents: {
      get: async (id: string) => (id === agent?.id ? agent : null),
      listAll: async () => [],
    },
    workspaces: { get: async () => workspace },
    hosts: { directory: vi.fn(), use: vi.fn() },
    admit: vi.fn(),
    attention: vi.fn(),
    now: () => now,
  };
  let service = new ProjectLeadReports(file, deps);
  const connection = { serverId: "home", conduit: "authenticated-conduit" };
  const sync = {
    bindingId: randomUUID(),
    coordinatorId: "lead",
    subordinateId: "project",
    workspaceId: "workspace",
    acknowledgedReportIds: [],
  };
  const submit = (text: string) => ({ reportId: randomUUID(), kind: "progress" as const, text });
  const stale = submit("queued while Home is away");
  const delivered = submit("delivered ahead of the disconnection");
  try {
    await service.synchronize(connection, sync, () => true);
    expect(await service.submit("project", stale)).toMatchObject({ status: "queued" });
    expect(await service.submit("project", delivered)).toMatchObject({ status: "queued" });
    await service.synchronize(
      connection,
      { ...sync, acknowledgedReportIds: [delivered.reportId] },
      () => true,
    );
    await service.close();
    service = new ProjectLeadReports(file, deps);
    expect(await service.receipt("project", delivered.reportId)).toMatchObject({
      status: "delivered",
    });
    now += 15 * day;
    expect(await service.receipt("project", stale.reportId)).toMatchObject({ status: "expired" });
    expect(await service.synchronize(connection, sync, () => true)).toEqual([]);
    now += 16 * day;
    expect(await service.synchronize(connection, sync, () => true)).toEqual([]);
    expect(await service.receipt("project", stale.reportId)).toEqual({ status: "not_found" });
    expect(await service.receipt("project", delivered.reportId)).toEqual({ status: "not_found" });
    expect(await service.submit("project", submit("new work"))).toMatchObject({ status: "queued" });
  } finally {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  }
});
