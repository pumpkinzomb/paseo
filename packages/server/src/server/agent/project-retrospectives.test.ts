import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { UpdateAdmissionFence } from "../update-quiescence.js";
import type { ProjectRetrospectiveRequest } from "./agent-sdk-types.js";
import { ProjectRetrospectiveStore } from "./project-retrospective-store.js";
import {
  nextDailyRetrospective,
  parseRetrospectiveCommand,
  ProjectRetrospectives,
} from "./project-retrospectives.js";

test("daily schedule uses the owner's explicit offset, including date rollover", () => {
  const now = Date.parse("2026-12-02T14:00:00.000Z");
  expect(parseRetrospectiveCommand("/retro on 23:30 +09:00")).toEqual({
    kind: "on",
    time: "23:30",
    offset: "+09:00",
  });
  expect(new Date(nextDailyRetrospective("23:30", "+09:00", now)).toISOString()).toBe(
    "2026-12-02T14:30:00.000Z",
  );
  expect(new Date(nextDailyRetrospective("23:00", "+09:00", now)).toISOString()).toBe(
    "2026-12-03T14:00:00.000Z",
  );
  expect(parseRetrospectiveCommand("/retrospection")).toBeNull();
  expect(() => parseRetrospectiveCommand("/retro on 25:00 +09:00")).toThrow();
});

test("due retrospective uses same-project reports only and requires separate review", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-project-retro-"));
  const store = new ProjectRetrospectiveStore(join(root, "retrospectives.json"));
  const world = {
    alpha: { workspaceId: "a", projectId: "one" },
    beta: { workspaceId: "b", projectId: "two" },
    successor: { workspaceId: "c", projectId: "one" },
  };
  const records = new Map(Object.entries(world));
  let now = Date.parse("2026-12-02T13:50:00.000Z");
  const reportId = randomUUID();
  const otherId = randomUUID();
  const propose = vi.fn(async (_request: ProjectRetrospectiveRequest) => ({
    lesson: "Verify both installed versions before closing the rollout.",
    evidenceIds: [reportId],
    wikiTopic: "deployment" as const,
  }));
  const session = { proposeProjectRetrospective: propose };
  const alpha = { workspaceId: "a", lifecycle: "idle", session };
  const beta = { workspaceId: "b", lifecycle: "running", session };
  const manager = {
    getAgent: (id: string) =>
      new Map([
        ["alpha", alpha],
        ["beta", beta],
      ]).get(id),
    updateAdmission: new UpdateAdmissionFence(),
  };
  const service = new ProjectRetrospectives({
    store,
    agents: {
      get: async (id: string) => {
        const found = records.get(id);
        return found
          ? { id, workspaceId: found.workspaceId, labels: { "paseo.role": "assistant" } }
          : null;
      },
    },
    workspaces: {
      get: async (id: string) => {
        const row = Object.values(world).find((item) => item.workspaceId === id);
        return row ? { ...row, archivedAt: null } : null;
      },
      listAll: async () => [],
    },
    projects: { get: async (id: string) => ({ projectId: id, archivedAt: null }) },
    manager,
    logger: createTestLogger(),
    now: () => now,
  });
  const allow = () => true;
  const on = parseRetrospectiveCommand("/retro on 23:00 +09:00")!;
  try {
    await expect(service.ownerCommand("alpha", on, () => false)).rejects.toThrow("permission");
    expect(await store.due(now)).toEqual([]);
    await service.ownerCommand("alpha", on, allow);
    await service.ownerCommand("beta", on, allow);
    await service.recordReport("alpha", {
      id: reportId,
      kind: "failed",
      text: "Receipt A distinguished build from install.",
    });
    await service.recordReport("beta", {
      id: otherId,
      kind: "completed",
      text: "PRIVATE unrelated outcome",
    });
    await expect(
      service.recordReport("successor", { id: randomUUID(), kind: "failed", text: "not selected" }),
    ).rejects.toThrow("selected");
    await service.tick();
    expect(propose).not.toHaveBeenCalled();
    now = Date.parse("2026-12-02T14:00:00.000Z");
    await Promise.all([service.tick(), service.tick()]);
    expect(propose).toHaveBeenCalledTimes(1);
    expect(propose.mock.calls[0]?.[0].evidence).toEqual([
      { id: reportId, kind: "failed", text: "Receipt A distinguished build from install." },
    ]);
    const pending = (await service.readReview("alpha")).pending!;
    expect(pending.evidenceIds).toEqual([reportId]);
    expect((await service.readMemory("successor")).memory).toEqual([]);
    await expect(service.review("beta", pending.id, "approve", allow)).rejects.toThrow();
    await expect(service.review("successor", pending.id, "approve", allow)).rejects.toThrow(
      "selected",
    );
    expect(await service.readWiki("successor", "deployment")).toMatchObject({ entries: [] });
    expect(await service.readWikiEntry("successor", "deployment", pending.id)).toMatchObject({
      entry: null,
    });
    await service.review("alpha", pending.id, "approve", allow);
    expect(await service.readWiki("successor", "index")).toEqual({
      projectId: "one",
      topics: [
        { topic: "deployment", title: "배포 절차", count: 1 },
        { topic: "decisions", title: "결정 이력", count: 0 },
        { topic: "recurring-bugs", title: "반복 버그", count: 0 },
      ],
    });
    expect(await service.readWiki("successor", "deployment")).toMatchObject({
      entries: [{ evidenceIds: [reportId], approvedAt: now }],
    });
    expect(await service.readWiki("beta", "deployment")).toMatchObject({ entries: [] });
    expect(await service.readWiki("successor", "decisions")).toMatchObject({ entries: [] });
    expect(await service.readWikiEntry("successor", "deployment", pending.id)).toMatchObject({
      entry: {
        id: pending.id,
        approvedAt: now,
        evidence: [{ id: reportId, ownerLookup: `/retro evidence ${reportId}` }],
      },
    });
    expect(await service.readWikiEntry("beta", "deployment", pending.id)).toMatchObject({
      entry: null,
    });
    expect(await service.readWikiEntry("successor", "decisions", pending.id)).toMatchObject({
      entry: null,
    });
    expect((await service.readMemory("successor")).memory).toMatchObject([
      {
        lesson: "Verify both installed versions before closing the rollout.",
        evidenceIds: [reportId],
      },
    ]);
    expect((await service.readMemory("beta")).memory).toEqual([]);
    await service.ownerCommand("alpha", { kind: "off" }, allow);
    expect((await service.readMemory("successor")).memory).toHaveLength(1);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
