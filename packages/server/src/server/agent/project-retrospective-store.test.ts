import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ProjectRetrospectiveStore,
  type RetrospectiveConfig,
  type RetrospectiveEvidence,
} from "./project-retrospective-store.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BASE = 1_800_000_000_000;
const FIRST = BASE + HOUR;
const CONFIG: RetrospectiveConfig = {
  enabled: true,
  intervalMinutes: 1440,
  ownerAgentId: "lead-a",
  firstRunAt: FIRST,
};

function report(id: string, recordedAt: number, projectId = "project-a"): RetrospectiveEvidence {
  return { projectId, id, recordedAt, kind: "completed", text: `Short report ${id}` };
}

describe("ProjectRetrospectiveStore", () => {
  let dir: string;
  let file: string;
  let store: ProjectRetrospectiveStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "paseo-retro-"));
    file = join(dir, "private", "retrospectives.json");
    store = new ProjectRetrospectiveStore(file);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("is opt-in and retains the chosen cadence even after a delayed or empty run", async () => {
    expect(await store.snapshot("project-a")).toEqual({
      config: null,
      nextRunAt: null,
      pending: null,
      memory: [],
    });
    expect(await store.begin("project-a", [report("r1", BASE)], FIRST)).toBeNull();
    await store.configure("project-a", CONFIG, BASE);
    expect(await store.due(FIRST - 1)).toEqual([]);
    expect(await store.due(FIRST)).toEqual(["project-a"]);
    expect(await store.begin("project-a", [], FIRST + 10 * MINUTE)).toBeNull();
    expect((await store.snapshot("project-a")).nextRunAt).toBe(FIRST + DAY);
    expect((await store.configure("project-a", CONFIG, FIRST + 11 * MINUTE)).nextRunAt).toBe(
      FIRST + DAY,
    );
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
  });

  it("does not store report text from supplied run input or expose suggestions before review", async () => {
    await store.configure("project-a", CONFIG, BASE);
    const value = report("r1", BASE);
    const run = await store.begin("project-a", [value], FIRST);
    expect(run).toMatchObject({ evidence: [value], memory: [], projectId: "project-a" });
    if (!run) throw new Error("Run missing");
    await store.finish(
      "project-a",
      run.id,
      { lesson: "Check the actual app version.", evidenceIds: ["r1"] },
      FIRST + 1,
    );
    expect((await store.snapshot("project-a")).memory).toEqual([]);
    expect((await store.snapshot("project-a")).pending).toMatchObject({
      id: run.id,
      evidenceIds: ["r1"],
    });
    expect(await readFile(file, "utf8")).not.toContain(value.text);
    expect(await store.due(FIRST + DAY)).toEqual([]);

    const reopened = new ProjectRetrospectiveStore(file);
    expect((await reopened.snapshot("project-a")).pending?.id).toBe(run.id);
    expect((await reopened.review("project-a", run.id, "approve", FIRST + 2)).memory).toMatchObject(
      [{ id: run.id, lesson: "Check the actual app version.", approvedAt: FIRST + 2 }],
    );
    await reopened.configure("project-a", { ...CONFIG, enabled: false }, FIRST + 3);
    expect(await reopened.due(FIRST + DAY)).toEqual([]);
    expect((await reopened.snapshot("project-a")).memory).toHaveLength(1);
  });

  it("serializes concurrent instances, recovers an expired lease, and never reprocesses a successful batch", async () => {
    await store.configure("project-a", CONFIG, BASE);
    const reopened = new ProjectRetrospectiveStore(file);
    const evidence = [report("r2", BASE + 1), report("r1", BASE)];
    const [one, two] = await Promise.all([
      store.begin("project-a", evidence, FIRST),
      reopened.begin("project-a", evidence, FIRST),
    ]);
    expect(one?.evidence.map(({ id }) => id)).toEqual(["r1", "r2"]);
    expect(two).toBeNull();
    if (!one) throw new Error("Run missing");
    const recoveryTime = FIRST + 10 * MINUTE;
    const recovered = await reopened.begin("project-a", evidence, recoveryTime);
    expect(recovered?.id).not.toBe(one.id);
    if (!recovered) throw new Error("Recovery run missing");
    await expect(store.finish("project-a", one.id, null, recoveryTime)).rejects.toThrow(
      "Retrospective run is no longer current",
    );
    await reopened.finish("project-a", recovered.id, null, recoveryTime);
    const next = await store.begin(
      "project-a",
      [...evidence, report("r2", FIRST + 1), report("r3", FIRST)],
      FIRST + DAY,
    );
    expect(next?.evidence.map(({ id }) => id)).toEqual(["r3"]);
  });

  it("rejects foreign evidence, invented citations, and repeated or cross-project approval", async () => {
    await store.configure("project-a", CONFIG, BASE);
    await store.configure("project-b", { ...CONFIG, ownerAgentId: "lead-b" }, BASE);
    await expect(
      store.begin("project-a", [report("r-b", BASE, "project-b")], FIRST),
    ).rejects.toThrow("another project");
    const run = await store.begin("project-a", [report("r-a", BASE)], FIRST);
    if (!run) throw new Error("Run missing");
    await expect(
      store.finish("project-a", run.id, { lesson: "Do it.", evidenceIds: ["r-b"] }, FIRST + 1),
    ).rejects.toThrow("outside its run");
    await store.finish("project-a", run.id, { lesson: "Do it.", evidenceIds: ["r-a"] }, FIRST + 1);
    await expect(store.review("project-b", run.id, "approve", FIRST + 1)).rejects.toThrow(
      "no longer current",
    );
    expect((await store.review("project-a", run.id, "reject", FIRST + 1)).memory).toEqual([]);
    await expect(store.review("project-a", run.id, "approve", FIRST + 1)).rejects.toThrow(
      "no longer current",
    );
  });

  it("keeps only the approved replacement in active memory without rewriting historical lessons", async () => {
    await store.configure("project-a", CONFIG, BASE);
    const one = await store.begin("project-a", [report("r1", BASE)], FIRST);
    if (!one) throw new Error("Run missing");
    await store.finish(
      "project-a",
      one.id,
      { lesson: "First rule.", evidenceIds: ["r1"], wikiTopic: "decisions" },
      FIRST + 1,
    );
    await store.review("project-a", one.id, "approve", FIRST + 2);
    const time = FIRST + DAY;
    const two = await store.begin("project-a", [report("r2", time - 1)], time);
    if (!two) throw new Error("Run missing");
    await store.finish(
      "project-a",
      two.id,
      {
        lesson: "Corrected rule.",
        evidenceIds: ["r2"],
        supersedesId: one.id,
      },
      time + 1,
    );
    expect((await store.snapshot("project-a")).memory.map(({ lesson }) => lesson)).toEqual([
      "[결정 이력] First rule.",
    ]);
    expect(
      (await store.review("project-a", two.id, "approve", time + 2)).memory.map(
        ({ lesson }) => lesson,
      ),
    ).toEqual(["[결정 이력] Corrected rule."]);
    expect(await store.getApprovedWikiLesson("project-a", one.id, "decisions")).toMatchObject({
      id: one.id, supersededBy: two.id, evidenceIds: ["r1"],
    });
    expect(await store.getApprovedWikiLesson("project-a", two.id, "decisions")).toMatchObject({
      id: two.id, supersedesId: one.id, evidenceIds: ["r2"],
    });
    const persisted: unknown = JSON.parse(await readFile(file, "utf8"));
    expect(JSON.stringify(persisted)).not.toContain("wikiTopic");
    expect(persisted).toMatchObject({
      projects: [
        { memory: [
          { id: one.id, lesson: "[결정 이력] First rule.", supersededBy: two.id },
          { id: two.id, lesson: "[결정 이력] Corrected rule." },
        ] },
      ],
    });
  });

  it("does not advance past reports outside the bounded model input", async () => {
    await store.configure("project-a", CONFIG, BASE);
    const evidence = Array.from({ length: 13 }, (_, index) => report(`r${index}`, BASE + index));
    const run = await store.begin("project-a", evidence, FIRST);
    if (!run) throw new Error("Run missing");
    expect(run.evidence).toEqual(evidence.slice(0, 12));
    await expect(
      store.finish(
        "project-a",
        run.id,
        { lesson: "Unseen evidence.", evidenceIds: ["r12"] },
        FIRST + 1,
      ),
    ).rejects.toThrow("outside its run");
    await store.finish("project-a", run.id, null, FIRST + 1);
    expect((await store.begin("project-a", evidence, FIRST + DAY))?.evidence).toEqual(
      evidence.slice(12),
    );
  });

  it("intakes short same-project reports idempotently, rejects collisions, and expires old intake", async () => {
    await store.configure("project-a", CONFIG, BASE);
    const value = report("r1", BASE);
    await Promise.all([
      store.recordReport(value, BASE),
      store.recordReport({ ...value, recordedAt: BASE + 1 }, BASE + 1),
    ]);
    await expect(store.recordReport({ ...value, text: "changed" }, BASE)).rejects.toThrow(
      "Conflicting retrospective evidence ID",
    );
    await expect(store.recordReport(report("r2", BASE, "project-b"), BASE)).rejects.toThrow(
      "not configured",
    );
    expect(await store.listReports("project-a", BASE)).toEqual([value]);
    expect(await store.listReports("project-b", BASE)).toEqual([]);
    const run = await store.begin("project-a", [value], FIRST);
    if (!run) throw new Error("Run missing");
    await expect(store.recordReport(report("earlier", BASE - 1), FIRST)).rejects.toThrow(
      "arrived behind the review cursor",
    );
    await store.abandon("project-a", run.id, FIRST);
    expect(await store.listReports("project-a", BASE + 30 * DAY)).toEqual([]);
  });
});
