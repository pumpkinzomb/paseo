import { rankMemory } from "./memory-recall.js";
import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { writePrivateFileAtomic } from "../private-files.js";

const MINUTE = 60_000;
const MIN_INTERVAL_MINUTES = 60;
const MAX_INTERVAL_MINUTES = 7 * 24 * 60;
const FIRST_LOOKBACK = 24 * 60 * MINUTE;
const REPORT_RETENTION = 30 * 24 * 60 * MINUTE;
const MAX_REPORTS = 100;
const RUN_LEASE = 10 * MINUTE;
const MAX_BATCH = 12;
const MAX_PROCESSED_IDS = 512;
const MAX_PROJECTS = 64;
const MAX_ACTIVE_MEMORY = 12;
const MAX_MEMORY_HISTORY = 48;
const MAX_STORE_BYTES = 8 * 1024 * 1024;

const idSchema = z.string().min(1).max(180);
const timeSchema = z.number().int().nonnegative().max(8_640_000_000_000_000);
const cursorSchema = z.object({ recordedAt: timeSchema, id: z.string().max(180) }).strict();
export const retrospectiveConfigSchema = z
  .object({
    enabled: z.boolean(),
    intervalMinutes: z.number().int().min(MIN_INTERVAL_MINUTES).max(MAX_INTERVAL_MINUTES),
    ownerAgentId: idSchema,
    firstRunAt: timeSchema.optional(),
  })
  .strict();
export const retrospectiveEvidenceSchema = cursorSchema
  .extend({
    projectId: idSchema,
    id: idSchema,
    kind: z.enum(["completed", "failed", "blocked"]),
    text: z.string().trim().min(1).max(4000),
  })
  .strict();
export const projectWikiTopics = ["deployment", "decisions", "recurring-bugs"] as const;
export type ProjectWikiTopic = (typeof projectWikiTopics)[number];
export type ProjectWikiSelection = "index" | ProjectWikiTopic;
const projectWikiTopicSchema = z.enum(projectWikiTopics);
export const projectWikiTitles = {
  deployment: "배포 절차",
  decisions: "결정 이력",
  "recurring-bugs": "반복 버그",
} as const;

// Persist categorization as a readable heading on the existing lesson string.
// Older builds can still read the same store during installed-app rollback.
function wikiHeading(topic: ProjectWikiTopic): string {
  return `[${projectWikiTitles[topic]}] `;
}

export function splitProjectWikiLesson(lesson: string) {
  const topic = projectWikiTopics.find((candidate) => lesson.startsWith(wikiHeading(candidate)));
  return topic ? { topic, lesson: lesson.slice(wikiHeading(topic).length) } : { lesson };
}

function labelProjectWikiLesson(lesson: string, topic?: ProjectWikiTopic | null): string {
  const plain = splitProjectWikiLesson(lesson).lesson;
  return topic && plain ? wikiHeading(topic) + plain : plain || lesson;
}

export const retrospectiveProposalSchema = z
  .object({
    lesson: z.string().trim().min(1).max(480),
    evidenceIds: z.array(idSchema).min(1).max(MAX_BATCH),
    wikiTopic: projectWikiTopicSchema.nullish(),
    supersedesId: idSchema.optional(),
  })
  .strict()
  .refine(({ evidenceIds }) => new Set(evidenceIds).size === evidenceIds.length, {
    message: "Evidence IDs must be unique",
  });
const proposalSchema = z
  .object({
    id: z.uuid(),
    createdAt: timeSchema,
    lesson: z.string().trim().min(1).max(480),
    evidenceIds: z.array(idSchema).min(1).max(MAX_BATCH),
    supersedesId: idSchema.optional(),
  })
  .strict();
const memorySchema = proposalSchema
  .extend({ approvedAt: timeSchema, supersededBy: z.uuid().optional() })
  .strict();
const leaseSchema = z
  .object({
    id: z.uuid(),
    expiresAt: timeSchema,
    through: cursorSchema,
    evidenceIds: z.array(idSchema).min(1).max(MAX_BATCH),
  })
  .strict();
const projectSchema = z
  .object({
    id: idSchema,
    config: retrospectiveConfigSchema,
    nextRunAt: timeSchema.nullable(),
    cursor: cursorSchema,
    active: leaseSchema.nullable(),
    pending: proposalSchema.nullable(),
    memory: z.array(memorySchema).max(MAX_MEMORY_HISTORY),
    reports: z.array(retrospectiveEvidenceSchema).max(MAX_REPORTS),
    processed: z
      .array(z.object({ id: idSchema, processedAt: timeSchema }).strict())
      .max(MAX_PROCESSED_IDS),
  })
  .strict();
const storeSchema = z
  .object({ version: z.literal(1), projects: z.array(projectSchema).max(MAX_PROJECTS) })
  .strict();

export type RetrospectiveConfig = z.infer<typeof retrospectiveConfigSchema>;
export type RetrospectiveEvidence = z.infer<typeof retrospectiveEvidenceSchema>;
export type RetrospectiveProposal = z.infer<typeof retrospectiveProposalSchema>;
type StoredProposal = z.infer<typeof proposalSchema>;
type Memory = z.infer<typeof memorySchema>;
type Project = z.infer<typeof projectSchema>;
type Store = z.infer<typeof storeSchema>;
type Cursor = z.infer<typeof cursorSchema>;

/** A paused project retains its reviewed memories; only the active 12 are returned.
 * A null config means the project never opted in. A pending proposal blocks the
 * next run until its owner reviews it. Dates are Unix milliseconds. */
export interface RetrospectiveSnapshot {
  config: RetrospectiveConfig | null;
  nextRunAt: number | null;
  pending: StoredProposal | null;
  memory: Memory[];
}

export interface RetrospectiveRun {
  id: string;
  projectId: string;
  evidence: RetrospectiveEvidence[];
  memory: Memory[];
}

const EMPTY: Store = { version: 1, projects: [] };
const lanes = new Map<string, Promise<unknown>>();

function assertTime(now: number): number {
  return timeSchema.parse(now);
}

function compareEvidence(left: Cursor, right: Cursor): number {
  if (left.recordedAt !== right.recordedAt) return left.recordedAt - right.recordedAt;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

function normalizedLesson(input: string) {
  return splitProjectWikiLesson(input)
    .lesson.normalize("NFC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLowerCase();
}

function activeMemory(project: Project | undefined): Memory[] {
  return project?.memory.filter((item) => item.supersededBy === undefined).toReversed() ?? [];
}

function present(project: Project | undefined): RetrospectiveSnapshot {
  return {
    config: project?.config ?? null,
    nextRunAt: project?.nextRunAt ?? null,
    pending: project?.pending ?? null,
    memory: activeMemory(project),
  };
}

function isDue(project: Project, now: number): boolean {
  return (
    project.config.enabled &&
    project.nextRunAt !== null &&
    project.nextRunAt <= now &&
    !project.pending &&
    (!project.active || project.active.expiresAt <= now)
  );
}

function nextRun(project: Project, now: number): number {
  const interval = project.config.intervalMinutes * MINUTE;
  const previous = project.nextRunAt ?? now;
  const steps = Math.max(1, Math.floor((now - previous) / interval) + 1);
  return assertTime(previous + steps * interval);
}

function requireProject(store: Store, projectId: string): Project {
  const project = store.projects.find((item) => item.id === projectId);
  if (!project) throw new Error("Project retrospective is not configured");
  return project;
}

function nextBatch(project: Project, reports: readonly RetrospectiveEvidence[], now: number) {
  const candidates = new Map<string, RetrospectiveEvidence>();
  const seen = new Set(project.processed.map(({ id }) => id));
  for (const value of reports) {
    const report = retrospectiveEvidenceSchema.parse(value);
    if (report.projectId !== project.id)
      throw new Error("Retrospective report belongs to another project");
    if (
      seen.has(report.id) ||
      report.recordedAt > now ||
      report.recordedAt <= now - REPORT_RETENTION ||
      compareEvidence(report, project.cursor) <= 0
    )
      continue;
    const prior = candidates.get(report.id);
    if (prior && JSON.stringify(prior) !== JSON.stringify(report))
      throw new Error("Conflicting retrospective evidence ID");
    candidates.set(report.id, report);
  }
  return [...candidates.values()].sort(compareEvidence).slice(0, MAX_BATCH);
}

/** The daemon owns this file and its one cross-process writer. Never access a live app data file
 * through a second daemon. Same-process instances share a transaction lane for this path. */
export class ProjectRetrospectiveStore {
  private readonly file: string;

  private indexed = false;
  constructor(
    file: string,
    private readonly catalog?: import("./local-memory-catalog.js").LocalMemoryCatalog,
  ) {
    this.file = resolve(file);
  }

  private async read(): Promise<Store> {
    let body: string;
    try {
      const stat = await lstat(this.file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_STORE_BYTES)
        throw new Error("Invalid project retrospective store");
      body = await readFile(this.file, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return structuredClone(EMPTY);
      throw error;
    }
    if (Buffer.byteLength(body) > MAX_STORE_BYTES)
      throw new Error("Project retrospective store too large");
    return storeSchema.parse(JSON.parse(body));
  }

  private transact<T>(apply: (state: Store) => T): Promise<T> {
    const work = (lanes.get(this.file) ?? Promise.resolve()).then(async () => {
      const state = await this.read();
      const previous = JSON.stringify(state);
      const result = apply(state);
      const updated = JSON.stringify(state);
      if (updated !== previous) {
        storeSchema.parse(state);
        if (Buffer.byteLength(updated) > MAX_STORE_BYTES)
          throw new Error("Project retrospective store is full");
        await writePrivateFileAtomic(this.file, updated);
      }
      if (this.catalog && (!this.indexed || previous !== updated)) {
        this.indexed = this.catalog.projects(
          state.projects.flatMap((project) =>
            activeMemory(project).map((entry) => ({
              project: project.id,
              id: entry.id,
              approvedAt: entry.approvedAt,
            })),
          ),
        );
      }
      return result;
    });
    const tail = work.then(
      () => undefined,
      () => undefined,
    );
    lanes.set(this.file, tail);
    void tail.then(() => lanes.get(this.file) === tail && lanes.delete(this.file));
    return work;
  }

  configure(
    projectId: string,
    config: RetrospectiveConfig,
    now = Date.now(),
    expectedOwner?: string | null,
  ) {
    idSchema.parse(projectId);
    now = assertTime(now);
    const checked = retrospectiveConfigSchema.parse(config);
    return this.transact((store) => {
      const existing = store.projects.find((project) => project.id === projectId);
      if (expectedOwner !== undefined && (existing?.config.ownerAgentId ?? null) !== expectedOwner)
        throw new Error("Project retrospective owner changed");
      if (existing && JSON.stringify(existing.config) === JSON.stringify(checked))
        return present(existing);
      if (checked.enabled && checked.firstRunAt !== undefined && checked.firstRunAt < now)
        throw new Error("First retrospective run must not be in the past");
      const nextRunAt = checked.enabled
        ? (checked.firstRunAt ?? assertTime(now + checked.intervalMinutes * MINUTE))
        : null;
      if (existing) {
        existing.config = checked;
        existing.nextRunAt = nextRunAt;
        existing.active = null;
        return present(existing);
      }
      if (!checked.enabled) return present(undefined);
      if (store.projects.length >= MAX_PROJECTS)
        throw new Error("Project retrospective limit reached");
      // An empty ID puts the exclusive cursor before all real evidence at the same timestamp.
      const project: Project = {
        id: projectId,
        config: checked,
        nextRunAt,
        cursor: { recordedAt: Math.max(0, now - FIRST_LOOKBACK), id: "" },
        active: null,
        pending: null,
        memory: [],
        reports: [],
        processed: [],
      };
      store.projects.push(project);
      return present(project);
    });
  }

  async getApprovedWikiLesson(projectId: string, entryId: string, topic: ProjectWikiTopic) {
    idSchema.parse(projectId);
    z.uuid().parse(entryId);
    return this.transact((store) => {
      const entry = store.projects
        .find((project) => project.id === projectId)
        ?.memory.find((item) => item.id === entryId);
      return entry && splitProjectWikiLesson(entry.lesson).topic === topic ? entry : null;
    });
  }

  saveConclusion(
    projectId: string,
    agentId: string,
    text: string,
    sources: Memory[],
    createdAt: number,
  ) {
    const ids = new Set<string>();
    if (sources.length < 2 || sources.length > 6 || !text.trim() || text.length > 360) return;
    for (const source of sources) {
      if (source.supersededBy || source.evidenceIds.some((id) => ids.has(id))) return;
      for (const id of source.evidenceIds) ids.add(id);
    }
    this.catalog?.saveConclusion(projectId, agentId, {
      text,
      sourceIds: sources.map((note) => note.id),
      createdAt,
    });
  }

  conclusion(projectId: string, agentId: string, snapshot: RetrospectiveSnapshot) {
    if (!snapshot.config?.enabled || snapshot.config.ownerAgentId !== agentId) return {};
    const value = this.catalog?.conclusion(projectId, agentId);
    if (!value || !value.sourceIds.every((id) => snapshot.memory.some((note) => note.id === id)))
      return {};
    return {
      inferredConclusion: {
        ...value,
        confidence: value.sourceIds.length >= 3 ? "high" : "moderate",
      },
    };
  }

  async rankApproved(projectId: string, query: string, memory: Memory[], now: number) {
    const notes = memory.map((entry) =>
      Object.assign({}, entry, splitProjectWikiLesson(entry.lesson)),
    );
    const similarities = await this.catalog?.recall(
      projectId,
      query,
      notes.map((note) => ({
        locator: note.id,
        text: note.lesson,
        title: note.topic,
        updated: note.approvedAt,
        evidence: note.evidenceIds,
      })),
    );
    return rankMemory(
      query,
      notes,
      (note) => ({
        title: note.topic,
        text: note.lesson,
        updated: note.approvedAt,
        evidence: note.evidenceIds,
      }),
      similarities,
      now,
    );
  }

  snapshot(projectId: string): Promise<RetrospectiveSnapshot> {
    idSchema.parse(projectId);
    return this.transact((store) => present(store.projects.find((row) => row.id === projectId)));
  }

  /** Store a deliberate concise report, not a project transcript or agent output stream. */
  recordReport(
    report: RetrospectiveEvidence,
    now = Date.now(),
    expectedOwner?: string,
  ): Promise<void> {
    now = assertTime(now);
    const checked = retrospectiveEvidenceSchema.parse(report);
    return this.transact((store) => {
      const project = requireProject(store, checked.projectId);
      if (
        expectedOwner !== undefined &&
        (!project.config.enabled || project.config.ownerAgentId !== expectedOwner)
      )
        throw new Error("Project retrospective intake is no longer authorized");
      project.reports = project.reports.filter(
        (entry) => entry.recordedAt > now - REPORT_RETENTION,
      );
      if (checked.recordedAt > now || checked.recordedAt <= now - REPORT_RETENTION)
        throw new Error("Retrospective report time is outside its retention window");
      const existing = project.reports.find((entry) => entry.id === checked.id);
      if (existing) {
        // recordedAt is assigned by the daemon, not part of the caller's payload.
        if (existing.text !== checked.text || existing.kind !== checked.kind)
          throw new Error("Conflicting retrospective evidence ID");
        return;
      }
      if (project.processed.some((entry) => entry.id === checked.id))
        throw new Error("Retrospective evidence ID was already processed");
      // Never accept a new event behind the cursor or the current leased batch:
      // an accepted report must be available to a subsequent review.
      const through = project.active?.through ?? project.cursor;
      if (compareEvidence(checked, through) <= 0)
        throw new Error("Retrospective report arrived behind the review cursor");
      if (project.reports.length >= MAX_REPORTS)
        throw new Error("Project retrospective report storage is full");
      project.reports.push(checked);
    });
  }

  listReports(projectId: string, now = Date.now()): Promise<RetrospectiveEvidence[]> {
    idSchema.parse(projectId);
    now = assertTime(now);
    return this.transact((store) => {
      const project = store.projects.find((item) => item.id === projectId);
      if (!project) return [];
      project.reports = project.reports.filter(
        (entry) => entry.recordedAt > now - REPORT_RETENTION,
      );
      return project.reports.slice().sort(compareEvidence);
    });
  }

  due(now = Date.now()): Promise<string[]> {
    now = assertTime(now);
    return this.transact((store) =>
      store.projects.filter((project) => isDue(project, now)).map((project) => project.id),
    );
  }

  begin(
    projectId: string,
    reports: readonly RetrospectiveEvidence[],
    now = Date.now(),
  ): Promise<RetrospectiveRun | null> {
    idSchema.parse(projectId);
    now = assertTime(now);
    return this.transact((store) => {
      const project = store.projects.find((item) => item.id === projectId);
      if (!project || !isDue(project, now)) return null;
      project.processed = project.processed.filter(
        (entry) => entry.processedAt > now - REPORT_RETENTION,
      );
      const evidence = nextBatch(project, reports, now);
      const last = evidence.at(-1);
      if (!last) {
        project.active = null;
        project.nextRunAt = nextRun(project, now);
        return null;
      }
      const id = randomUUID();
      project.active = {
        id,
        expiresAt: assertTime(now + RUN_LEASE),
        through: { id: last.id, recordedAt: last.recordedAt },
        evidenceIds: evidence.map((report) => report.id),
      };
      return { id, projectId, evidence, memory: activeMemory(project) };
    });
  }

  finish(
    projectId: string,
    runId: string,
    submitted: RetrospectiveProposal | null,
    now = Date.now(),
  ) {
    idSchema.parse(projectId);
    z.uuid().parse(runId);
    now = assertTime(now);
    const checked = submitted === null ? null : retrospectiveProposalSchema.parse(submitted);
    return this.transact((store) => {
      const project = requireProject(store, projectId);
      const active = project.active;
      if (!active || active.id !== runId || active.expiresAt <= now || project.pending)
        throw new Error("Retrospective run is no longer current");
      if (checked) {
        if (checked.evidenceIds.some((id) => !active.evidenceIds.includes(id)))
          throw new Error("Retrospective proposal cites evidence outside its run");
        if (
          checked.supersedesId &&
          !activeMemory(project).some((entry) => entry.id === checked.supersedesId)
        )
          throw new Error("Memory to supersede is not active in this project");
        const { wikiTopic, ...proposal } = checked;
        const previous = activeMemory(project).find((entry) => entry.id === proposal.supersedesId);
        const annotated = labelProjectWikiLesson(
          proposal.lesson,
          wikiTopic ?? (previous && splitProjectWikiLesson(previous.lesson).topic),
        );
        const lesson = normalizedLesson(annotated);
        if (!activeMemory(project).some((entry) => normalizedLesson(entry.lesson) === lesson))
          project.pending = proposalSchema.parse({
            ...proposal,
            lesson: annotated,
            id: runId,
            createdAt: now,
          });
      }
      project.processed = project.processed.filter(
        (entry) => entry.processedAt > now - REPORT_RETENTION,
      );
      if (project.processed.length + active.evidenceIds.length > MAX_PROCESSED_IDS)
        throw new Error("Project retrospective receipt storage is full");
      project.processed.push(...active.evidenceIds.map((id) => ({ id, processedAt: now })));
      project.cursor = active.through;
      project.active = null;
      project.nextRunAt = nextRun(project, now);
      return present(project);
    });
  }

  abandon(projectId: string, runId: string, now = Date.now()) {
    idSchema.parse(projectId);
    z.uuid().parse(runId);
    now = assertTime(now);
    return this.transact((store) => {
      const project = store.projects.find((item) => item.id === projectId);
      if (project?.active?.id !== runId) return false;
      project.active = null;
      project.nextRunAt = project.config.enabled ? nextRun(project, now) : null;
      return true;
    });
  }

  review(
    projectId: string,
    proposalId: string,
    decision: "approve" | "reject",
    now = Date.now(),
    options?: { expectedOwner: string; supersedesId?: string },
  ) {
    idSchema.parse(projectId);
    z.uuid().parse(proposalId);
    z.enum(["approve", "reject"]).parse(decision);
    now = assertTime(now);
    return this.transact((store) => {
      const project = requireProject(store, projectId);
      if (options && project.config.ownerAgentId !== options.expectedOwner)
        throw new Error("Project retrospective review authority changed");
      const pending = project.pending;
      if (!pending || pending.id !== proposalId)
        throw new Error("Retrospective proposal is no longer current");
      const proposal = {
        ...pending,
        ...(options?.supersedesId ? { supersedesId: idSchema.parse(options.supersedesId) } : {}),
      };
      if (decision === "approve") {
        const existing = activeMemory(project);
        if (proposal.supersedesId) {
          const superseded = project.memory.find(
            (entry) => entry.id === proposal.supersedesId && entry.supersededBy === undefined,
          );
          if (!superseded) throw new Error("Memory to supersede is no longer active");
          superseded.supersededBy = proposal.id;
          const priorTopic = splitProjectWikiLesson(superseded.lesson).topic;
          if (!splitProjectWikiLesson(proposal.lesson).topic && priorTopic) {
            proposal.lesson = labelProjectWikiLesson(proposal.lesson, priorTopic);
          }
        } else if (existing.length >= MAX_ACTIVE_MEMORY) {
          throw new Error("Project memory is full; supersede an existing lesson");
        }
        project.memory.push(memorySchema.parse({ ...proposal, approvedAt: now }));
        if (project.memory.length > MAX_MEMORY_HISTORY) {
          const firstSuperseded = project.memory.findIndex(
            (entry) => entry.supersededBy !== undefined,
          );
          if (firstSuperseded < 0) throw new Error("Project memory history is full");
          project.memory.splice(firstSuperseded, 1);
        }
      }
      project.pending = null;
      return present(project);
    });
  }
}
