import { projectObservations } from "./project-observations.js";
import { isIndependentLead } from "@getpaseo/protocol/project-lead-links";
import type { Logger } from "pino";
import type { ProjectRegistry, WorkspaceRegistry } from "../workspace-registry.js";
import type { AgentSession } from "./agent-sdk-types.js";
import type { AgentStorage } from "./agent-storage.js";
import {
  ProjectRetrospectiveStore,
  projectWikiTopics,
  projectWikiTitles,
  splitProjectWikiLesson,
  type ProjectWikiSelection,
  type ProjectWikiTopic,
  type RetrospectiveEvidence,
  type RetrospectiveSnapshot,
} from "./project-retrospective-store.js";

const INTERVAL_MINUTES = 24 * 60;
const TICK_MS = 60_000;
const RUN_LIMIT_MS = 90_000;

type Command =
  | { kind: "status" }
  | { kind: "off" }
  | { kind: "on"; time: string; offset: string }
  | { kind: "approve"; id: string }
  | { kind: "reject"; id: string }
  | { kind: "evidence"; id: string };

export function parseRetrospectiveCommand(text: string): Command | null {
  if (!/^\s*\/retro(?:\s|$)/u.test(text)) return null;
  const [, action, first, second, extra] = text.trim().split(/\s+/u);
  if (!action || (action === "status" && !first)) return { kind: "status" };
  if (action === "off" && !first) return { kind: "off" };
  if (
    action === "on" &&
    first &&
    /^([01]\d|2[0-3]):[0-5]\d$/u.test(first) &&
    second &&
    /^[+-](?:0\d|1[0-3]):[0-5]\d$|^[+-]14:00$/u.test(second) &&
    !extra
  )
    return { kind: "on", time: first, offset: second };
  if ((action === "approve" || action === "reject" || action === "evidence") && first && !second)
    return { kind: action, id: first };
  throw new Error(
    "사용법: /retro, /retro on 23:00 +09:00, /retro off, /retro approve ID, /retro reject ID, /retro evidence ID",
  );
}

export function nextDailyRetrospective(time: string, offset: string, now: number): number {
  const [hour, minute] = time.split(":").map(Number);
  const [offsetHours, offsetMinutes] = offset.slice(1).split(":").map(Number);
  const shift = (offset[0] === "-" ? -1 : 1) * (offsetHours * 60 + offsetMinutes) * 60_000;
  const local = new Date(now + shift);
  local.setUTCHours(hour!, minute!, 0, 0);
  const scheduled = local.getTime() - shift;
  return scheduled <= now ? scheduled + INTERVAL_MINUTES * 60_000 : scheduled;
}

type LeadRecord = NonNullable<Awaited<ReturnType<AgentStorage["get"]>>>;
type WorkspaceRecord = NonNullable<Awaited<ReturnType<WorkspaceRegistry["get"]>>>;
type ProjectRecord = NonNullable<Awaited<ReturnType<ProjectRegistry["get"]>>>;
type LeadScopeRecord = Pick<
  LeadRecord,
  "labels" | "workspaceId" | "archivedAt" | "internal" | "background"
>;
function formatRetrospectiveStatus(snapshot: RetrospectiveSnapshot): string {
  const next = snapshot.nextRunAt === null ? "없음" : new Date(snapshot.nextRunAt).toISOString();
  const review = snapshot.pending
    ? `\n검토 대기 ${snapshot.pending.id}: ${snapshot.pending.lesson}`
    : "";
  const memory = snapshot.memory
    .slice(0, 6)
    .map((item) => `• ${item.lesson} (근거: ${item.evidenceIds.join(", ")})`);
  return [
    `프로젝트 회고: ${snapshot.config?.enabled ? "켜짐" : "꺼짐"} · 다음 실행(UTC): ${next}${review}`,
    ...memory,
  ].join("\n");
}

interface RuntimeLead {
  workspaceId?: string;
  lifecycle: string;
  session: Pick<AgentSession, "proposeProjectRetrospective"> | null;
}
interface Dependencies {
  store: ProjectRetrospectiveStore;
  agents: { get(id: string): Promise<LeadScopeRecord | null> };
  workspaces: {
    get(
      id: string,
    ): Promise<Pick<WorkspaceRecord, "workspaceId" | "projectId" | "archivedAt"> | null>;
    listAll(): Promise<
      Pick<WorkspaceRecord, "workspaceId" | "projectId" | "workspacePurpose" | "taskCompletion">[]
    >;
  };
  projects: { get(id: string): Promise<Pick<ProjectRecord, "projectId" | "archivedAt"> | null> };
  manager: {
    getAgent(id: string): RuntimeLead | null | undefined;
    updateAdmission: { enter(): (() => void) | null };
  };
  logger: Logger;
  now?: () => number;
  reviewPersonalMemory?: () => Promise<number>;
}

export class ProjectRetrospectives {
  private readonly stopSignal = new AbortController();
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private readonly running = new Map<string, AbortController>();
  private readonly now: () => number;

  constructor(private readonly deps: Dependencies) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (this.timer || this.stopSignal.signal.aborted) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    this.stopSignal.abort();
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async close(): Promise<void> {
    this.stop();
    await this.inFlight;
  }

  private projectForLead(agentId: string) {
    return this.resolveMemoryScope(agentId, false);
  }

  private async resolveMemoryScope(agentId: string, includeWorkers: boolean) {
    const { agents, workspaces, projects } = this.deps;
    const record = await agents.get(agentId);
    const worker =
      includeWorkers &&
      record &&
      !record.internal &&
      !record.background &&
      !record.archivedAt &&
      (record.labels["paseo.role"] === "worker" ||
        (record.labels["paseo.role"] === "assistant" && !!record.labels["paseo.parent-agent-id"]));
    if (!record || (!isIndependentLead(record) && !worker) || !record.workspaceId)
      throw new Error("An active independent project Lead is required");
    const workspace = await workspaces.get(record.workspaceId);
    if (!workspace?.projectId || workspace.archivedAt)
      throw new Error("The Lead workspace is not active");
    const project = await projects.get(workspace.projectId);
    if (!project || project.archivedAt) throw new Error("The Lead project is not active");
    return { projectId: project.projectId, workspaceId: workspace.workspaceId };
  }

  async searchMemory(agentId: string, query: string) {
    const scope = await this.resolveMemoryScope(agentId, true);
    const { memory } = await this.deps.store.snapshot(scope.projectId);
    const ranked = await this.deps.store.rankApproved(scope.projectId, query, memory, this.now());
    const latest = await this.deps.store.snapshot(scope.projectId);
    const current = await this.resolveMemoryScope(agentId, true);
    if (scope.projectId !== current.projectId || scope.workspaceId !== current.workspaceId)
      throw new Error("Project identity changed");
    const active = new Set(latest.memory.map((m) => m.id));
    const matches = ranked.filter((hit) => hit.score > 0 && active.has(hit.item.id)).slice(0, 6);
    return {
      projectId: scope.projectId,
      ...projectObservations(latest.memory, new Set(matches.map((hit) => hit.item.id))),
      memory: matches.map(({ item, related }) =>
        Object.assign({}, item, {
          relatedIds: related.map((note) => note.id).filter((id) => active.has(id)),
        }),
      ),
    };
  }

  async readMemory(agentId: string) {
    const { projectId } = await this.projectForLead(agentId);
    const snapshot = await this.deps.store.snapshot(projectId);
    if ((await this.projectForLead(agentId)).projectId !== projectId)
      throw new Error("Project identity changed");
    return {
      projectId,
      ...projectObservations(snapshot.memory),
      ...this.deps.store.conclusion(projectId, agentId, snapshot),
      memory: snapshot.memory.slice(0, 6).map((entry) =>
        Object.assign({}, entry, {
          lesson: splitProjectWikiLesson(entry.lesson).lesson,
        }),
      ),
      enabledForThisLead: snapshot.config?.ownerAgentId === agentId && snapshot.config.enabled,
      pendingReview: snapshot.config?.ownerAgentId === agentId && snapshot.pending !== null,
    };
  }

  async readWiki(agentId: string, selection: ProjectWikiSelection) {
    const { projectId, workspaceId } = await this.projectForLead(agentId);
    const { memory } = await this.deps.store.snapshot(projectId);
    const scope = await this.projectForLead(agentId);
    if (scope.projectId !== projectId || scope.workspaceId !== workspaceId)
      throw new Error("Project identity changed");
    const byTopic = (topic: (typeof projectWikiTopics)[number]) =>
      memory.filter((item) => splitProjectWikiLesson(item.lesson).topic === topic);
    if (selection === "index") {
      return {
        projectId,
        topics: projectWikiTopics.map((topic) => ({
          topic,
          title: projectWikiTitles[topic],
          count: byTopic(topic).length,
        })),
      };
    }
    return {
      projectId,
      topic: selection,
      title: projectWikiTitles[selection],
      // The current store already bounds active lessons; expose at most one page at a time.
      entries: byTopic(selection).map(({ id, lesson, evidenceIds, approvedAt, supersedesId }) => ({
        id,
        lesson: splitProjectWikiLesson(lesson).lesson,
        evidenceIds,
        approvedAt,
        supersedesId: supersedesId ?? null,
      })),
    };
  }

  async readWikiEntry(agentId: string, topic: ProjectWikiTopic, entryId: string) {
    const { projectId, workspaceId } = await this.projectForLead(agentId);
    const entry = await this.deps.store.getApprovedWikiLesson(projectId, entryId, topic);
    const scope = await this.projectForLead(agentId);
    if (scope.projectId !== projectId || scope.workspaceId !== workspaceId)
      throw new Error("Project identity changed");
    if (!entry) return { projectId, topic, entry: null };
    return {
      projectId,
      topic,
      entry: {
        id: entry.id,
        lesson: splitProjectWikiLesson(entry.lesson).lesson,
        approvedAt: entry.approvedAt,
        supersedesId: entry.supersedesId ?? null,
        supersededBy: entry.supersededBy ?? null,
        evidence: entry.evidenceIds.map((id) => ({ id, ownerLookup: `/retro evidence ${id}` })),
      },
    };
  }

  async recordReport(
    agentId: string,
    input: Omit<RetrospectiveEvidence, "projectId" | "recordedAt">,
  ) {
    const { projectId } = await this.projectForLead(agentId);
    const snapshot = await this.deps.store.snapshot(projectId);
    if (snapshot.config?.ownerAgentId !== agentId || !snapshot.config.enabled)
      throw new Error("The selected project Lead does not have retrospectives enabled");
    if ((await this.projectForLead(agentId)).projectId !== projectId)
      throw new Error("Project identity changed");
    const now = this.now();
    await this.deps.store.recordReport({ ...input, projectId, recordedAt: now }, now, agentId);
    return { id: input.id, projectId };
  }

  async review(
    agentId: string,
    id: string,
    decision: "approve" | "reject",
    authorize: () => boolean,
    supersedesId?: string,
  ) {
    const { projectId } = await this.projectForLead(agentId);
    const snapshot = await this.deps.store.snapshot(projectId);
    if (snapshot.config?.ownerAgentId !== agentId)
      throw new Error("Only the selected project Lead may review this proposal");
    if ((await this.projectForLead(agentId)).projectId !== projectId || !authorize())
      throw new Error("Project review authority changed");
    if (decision === "approve") {
      const ids = new Set((await this.evidence(projectId)).map((evidence) => evidence.id));
      if (
        snapshot.pending?.id !== id ||
        snapshot.pending.evidenceIds.some((evidenceId) => !ids.has(evidenceId))
      )
        throw new Error("Not all cited evidence is still available for review");
    }
    if ((await this.projectForLead(agentId)).projectId !== projectId || !authorize())
      throw new Error("Project review authority changed");
    return this.deps.store.review(projectId, id, decision, this.now(), {
      expectedOwner: agentId,
      ...(supersedesId ? { supersedesId } : {}),
    });
  }

  async readReview(agentId: string) {
    const { projectId } = await this.projectForLead(agentId);
    const snapshot = await this.deps.store.snapshot(projectId);
    if (snapshot.config?.ownerAgentId !== agentId)
      throw new Error("Only the selected project Lead can view this pending review");
    const related = snapshot.pending
      ? (
          await this.deps.store.rankApproved(
            projectId,
            splitProjectWikiLesson(snapshot.pending.lesson).lesson,
            snapshot.memory,
            this.now(),
          )
        )
          .filter((hit) => hit.score > 0)
          .slice(0, 3)
          .map((hit) => hit.item)
      : [];
    const sources = snapshot.pending
      ? (await this.evidence(projectId)).filter((item) =>
          snapshot.pending?.evidenceIds.includes(item.id),
        )
      : [];
    const latest = await this.deps.store.snapshot(projectId);
    if ((await this.projectForLead(agentId)).projectId !== projectId)
      throw new Error("Project identity changed");
    if (latest.config?.ownerAgentId !== agentId || latest.pending?.id !== snapshot.pending?.id)
      throw Error("Review changed");
    return { pending: snapshot.pending, sources, ...(related.length ? { related } : {}) };
  }

  async ownerCommand(agentId: string, command: Command, authorize: () => boolean): Promise<string> {
    if (!authorize()) throw new Error("Authenticated owner permission is required");
    const { projectId, workspaceId } = await this.projectForLead(agentId);
    const store = this.deps.store;
    const snapshot = await store.snapshot(projectId);
    if (command.kind === "status") {
      if (!authorize()) throw new Error("Owner authority changed");
      return formatRetrospectiveStatus(snapshot);
    }
    if (command.kind === "evidence") {
      const evidence = (await this.evidence(projectId)).find((item) => item.id === command.id);
      if (!authorize()) throw new Error("Owner authority changed");
      return evidence
        ? `근거 ${evidence.id} (${evidence.kind}): ${evidence.text}`
        : "이 프로젝트에서 해당 근거를 찾을 수 없어.";
    }
    if (command.kind === "approve" || command.kind === "reject") {
      await this.review(agentId, command.id, command.kind, authorize);
      return command.kind === "approve"
        ? "이 개선점을 프로젝트 기억에 저장했어."
        : "이 개선점은 프로젝트 기억에 넣지 않았어.";
    }
    if (!authorize()) throw new Error("Owner authority changed");
    if (command.kind === "off") {
      if (!snapshot.config?.enabled) return "프로젝트 회고는 이미 꺼져 있어.";
      await store.configure(
        projectId,
        { ...snapshot.config, enabled: false },
        this.now(),
        snapshot.config.ownerAgentId,
      );
      this.running.get(projectId)?.abort();
      return "프로젝트 회고를 껐어. 기존 프로젝트 기억은 그대로야.";
    }
    return this.enable(
      agentId,
      { projectId, workspaceId },
      command,
      snapshot.config?.ownerAgentId,
      authorize,
    );
  }

  private async enable(
    agentId: string,
    { projectId, workspaceId }: { projectId: string; workspaceId: string },
    command: Extract<Command, { kind: "on" }>,
    previousOwner: string | undefined,
    authorize: () => boolean,
  ): Promise<string> {
    if (previousOwner && previousOwner !== agentId) {
      const previous = await this.deps.agents.get(previousOwner);
      if (previous && !previous.archivedAt)
        throw new Error("This project already has a selected Lead");
    }
    const agent = this.deps.manager.getAgent(agentId);
    if (agent?.workspaceId !== workspaceId || !agent.session?.proposeProjectRetrospective)
      throw new Error("This project Lead does not have a verified isolated retrospective runner");
    if ((await this.projectForLead(agentId)).projectId !== projectId || !authorize())
      throw new Error("Project ownership changed");
    const now = this.now();
    const firstRunAt = nextDailyRetrospective(command.time, command.offset, now);
    await this.deps.store.configure(
      projectId,
      { enabled: true, intervalMinutes: INTERVAL_MINUTES, ownerAgentId: agentId, firstRunAt },
      now,
      previousOwner ?? null,
    );
    this.running.get(projectId)?.abort();
    return `매일 ${command.time} (UTC${command.offset})에 프로젝트 회고를 실행할게. 승인 전에는 프로젝트 기억을 바꾸지 않아.`;
  }

  private async evidence(projectId: string): Promise<RetrospectiveEvidence[]> {
    const [reports, workspaces] = await Promise.all([
      this.deps.store.listReports(projectId, this.now()),
      this.deps.workspaces.listAll(),
    ]);
    const outcomes: RetrospectiveEvidence[] = [];
    for (const workspace of workspaces) {
      if (workspace.projectId !== projectId || workspace.workspacePurpose === undefined) continue;
      const completion = workspace.taskCompletion;
      const task = completion?.task;
      if (!task || (completion.state !== "retired" && completion.state !== "blocked")) continue;
      const recordedAt = Date.parse(task.updatedAt);
      if (!Number.isFinite(recordedAt)) continue;
      const kind = completion.state === "retired" ? "completed" : "blocked";
      const text = JSON.stringify({
        source: "Paseo task finalization receipt",
        workspaceId: workspace.workspaceId,
        state: completion.state,
        reviewedCommit: task.headSha,
        appliedRevision: task.appliedRevision,
        evidenceId: task.evidenceId,
        reason: (completion.reason ?? task.reason)?.slice(0, 240),
      });
      outcomes.push({
        projectId,
        id: `finalization:${task.id}:${completion.state}`,
        recordedAt,
        kind,
        text,
      });
    }
    return [...reports, ...outcomes];
  }

  tick(): Promise<void> {
    if (this.stopSignal.signal.aborted) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.runDue()
      .catch(() => this.deps.logger.warn("Project retrospective check failed"))
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  private async runDue(): Promise<void> {
    // Same existing heartbeat; no project data is passed to personal review.
    await this.deps
      .reviewPersonalMemory?.()
      .catch(() => this.deps.logger.warn("Personal memory retrospective deferred or failed"));
    for (const projectId of await this.deps.store.due(this.now())) {
      if (this.stopSignal.signal.aborted) return;
      try {
        await this.runProject(projectId);
      } catch {
        this.deps.logger.warn({ projectId }, "Project retrospective deferred or failed");
      }
    }
  }

  private saveObservation(
    projectId: string,
    agentId: string,
    selected: RetrospectiveSnapshot["memory"],
    observation?: import("./agent-sdk-types.js").MemoryConclusion,
  ) {
    if (!observation || !observation.indices.every((i) => Number.isInteger(i) && selected[i]))
      return;
    this.deps.store.saveConclusion(
      projectId,
      agentId,
      observation.text,
      observation.indices.map((i) => selected[i]),
      this.now(),
    );
  }

  private async runProject(projectId: string): Promise<void> {
    const { store, manager } = this.deps;
    const config = (await store.snapshot(projectId)).config;
    if (!config?.enabled) return;
    const agent = manager.getAgent(config.ownerAgentId);
    const session = agent?.session;
    const propose = session?.proposeProjectRetrospective?.bind(session);
    if (!agent || agent.lifecycle !== "idle" || !propose) return;
    const isCurrent = async () => {
      const scope = await this.projectForLead(config.ownerAgentId);
      return (
        scope.projectId === projectId &&
        scope.workspaceId === agent.workspaceId &&
        manager.getAgent(config.ownerAgentId) === agent &&
        agent.session === session &&
        agent.lifecycle === "idle"
      );
    };
    if (!(await isCurrent())) return;
    const release = manager.updateAdmission.enter();
    if (!release) return;
    const controller = new AbortController();
    this.running.set(projectId, controller);
    try {
      const evidence = await this.evidence(projectId);
      if (!(await isCurrent()) || this.stopSignal.signal.aborted || controller.signal.aborted)
        return;
      const run = await store.begin(projectId, evidence, this.now());
      if (!run) return;
      try {
        const signal = AbortSignal.any([
          this.stopSignal.signal,
          controller.signal,
          AbortSignal.timeout(RUN_LIMIT_MS),
        ]);
        const recalled = await store.rankApproved(
          projectId,
          run.evidence.map((e) => e.text).join(" "),
          run.memory,
          this.now(),
        );
        signal.throwIfAborted();
        if (!(await isCurrent())) throw Error("Project Lead changed during recall");
        const selected = recalled.slice(0, 6).map((hit) => hit.item);
        let observation: import("./agent-sdk-types.js").MemoryConclusion | undefined;
        const proposal = await propose({
          onConclusion: (value) => {
            observation = value;
          },
          evidence: run.evidence.map(({ id, kind, text }) => ({
            id,
            kind,
            text: text.slice(0, 480),
          })),
          memory: selected.map((item) => item.lesson),
          signal,
        });
        signal.throwIfAborted();
        if (!(await isCurrent())) throw new Error("Project Lead changed during retrospective");
        if (proposal) {
          const shown = new Set(run.evidence.map((item) => item.id));
          if (proposal.evidenceIds.some((id) => !shown.has(id)))
            throw new Error("Retrospective cited evidence not provided to its runner");
        }
        await store.finish(projectId, run.id, proposal, this.now());
        this.saveObservation(projectId, config.ownerAgentId, selected, observation);
      } catch (error) {
        await store.abandon(projectId, run.id, this.now());
        throw error;
      }
    } finally {
      this.running.delete(projectId);
      release();
    }
  }
}
