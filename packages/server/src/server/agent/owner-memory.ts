import { failureKind, MemoryDiagnostics, MemoryTrace } from "./memory-diagnostics.js";
import { memoryExcerpt } from "./memory-budget.js";
import { reviewBatch } from "./memory-backfill.js";
import { beginHistory, progressOf, resumeHistory, finishReview } from "./memory-history-queue.js";
import { inferAutomaticOwnerPreferences } from "./memory-preferences.js";
import { scanHistory, resumeRecovery } from "./memory-history-scan.js";
export { inferAutomaticOwnerPreferences };
import { commitNotebook, loadNotebook, type NotebookChange } from "./notebook-storage.js";
import type { DialogueCue } from "./memory-dialogue.js";
import {
  cleanWorkText,
  continuationQuery,
  handoffContext,
  workRecall,
  type WorkRecall,
} from "./work-memory.js";
import { PatternIndex, candidates as patternCandidates, readEpisodes } from "./memory-patterns.js";
import {
  experience,
  relatedEpisodes,
  initialRecovery,
  verifiedSignals,
} from "./memory-recovery.js";
import { networkSummary } from "./memory-network.js";
import { MemoryMapIndex } from "./memory-map-index.js";
import {
  MemoryCandidateStore,
  EVIDENCE_CAP,
  type CandidateState,
} from "./memory-candidate-store.js";
import { notebookInsights, historyReview } from "./memory-insights.js";
import {
  ConversationConsolidator,
  localDecision,
  SynthesisSkipped,
  decisionExcerpt,
  type SynthesisWork,
  type Decision,
  type SynthesisRequest,
} from "./memory-consolidation.js";
import { support, synthesize, canRevise, type Inference } from "./memory-synthesis.js";
import { boundedRecall } from "./memory-vectors.js";

import type { LocalMemoryCatalog } from "./local-memory-catalog.js";
import { personalFact, containsCredential, credentialLabel } from "./memory-facts.js";
import { isLegacyMemoryTopic } from "@getpaseo/protocol/memory-quality";
import { informativeObservation } from "./memory-topics.js";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";

import { isAssistantScratchDirectory } from "../default-assistant/index.js";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { type OwnerMemoryOperation, type OwnerMemorySnapshot } from "@getpaseo/protocol/messages";

export { withOwnerMemory, stripOwnerMemory } from "./memory-prompt.js";

const writers = new Map<string, Promise<unknown>>();

type MemoryCommand = { key: string; text: string } | { restore: string };
export function parseOwnerMemoryCommand(text: string): MemoryCommand | "help" | null {
  const input = text.trim();
  const restore = /^\/memory\s+restore\s+([^=\n]{1,60})$/iu.exec(input);
  if (restore) return { restore: restore[1].trim() };
  const match =
    /^(?:\/memory\s+(?:save|remember)\s+|기억해\s*줘\s*[:：]\s*)([^=\n]{1,60})\s*=\s*([\s\S]+)$/iu.exec(
      input,
    );
  if (match) return { key: match[1].trim(), text: match[2].trim() };
  return /^\/memory(?:\s|$)|^기억해\s*줘\s*[:：]/iu.test(input) ? "help" : null;
}

export interface MemoryMaintenance {
  action?: "inspect" | "repair" | "restore" | "retry";
  gapId?: string;
  offset?: number;
  key?: string;
  revision?: number;
}

interface CaptureSource {
  agentId: string;
  messageId?: string;
}

const EVIDENCE_TTL_MS = 14 * 24 * 60 * 60_000;

const DAILY_REVIEW_GAP_MS = 24 * 60 * 60_000;
export function isPersonalMemoryLead(
  home: string,
  agent: { cwd: string; labels: Record<string, string>; owner?: unknown } | null | undefined,
): boolean {
  if (
    !agent ||
    agent.owner ||
    agent.labels["paseo.role"] !== "assistant" ||
    agent.labels["paseo.parent-agent-id"]
  )
    return false;
  const directory = resolve(agent.cwd);
  if (
    !/^[a-f0-9]{24}$/.test(basename(directory)) ||
    !isAssistantScratchDirectory({ paseoHome: home, directory })
  )
    return false;
  if (dirname(directory) === resolve(home, "assistant")) return true;
  // A Git-external home sits beside the checkout containing this daemon's home.
  const path = relative(dirname(dirname(dirname(directory))), resolve(home));
  return path === "" || (path !== ".." && !path.startsWith(".." + sep));
}

// Never persist provider error text, which can contain private dialogue.
export class OwnerMemory {
  private readonly engine: ConversationConsolidator;
  private readonly patternIndex = new PatternIndex();
  private patternRefs(state: CandidateState, ids: string[], after: number) {
    return patternCandidates(
      [...(state.recovery?.episodes ?? []), ...(state.recentEpisodes ?? [])],
      ids,
      after,
    );
  }
  private async recoveryBoundary(snapshot: OwnerMemorySnapshot) {
    if (snapshot.recoveryAfter !== undefined) return snapshot.recoveryAfter;
    if (!snapshot.revision) return 0;
    return Date.parse((await this.lastChangedAt()) ?? "") || this.now();
  }
  private async stagePatterns(ids: string[], active: () => boolean) {
    const state = this.candidates.current,
      catalog = this.catalog;
    if (
      !state?.recovery ||
      state.recovery.unfinished ||
      !catalog?.synthesisModel()?.rerank ||
      !active()
    )
      return;
    const { after, patterns } = state.recovery;
    if (patterns?.pair.length) return;
    const used = [...new Set([...(patterns?.used ?? []), ...(state.reviewedSources ?? [])])].slice(
      -96,
    );
    const refs = this.patternRefs(state, ids, after).filter(
      (x) => !used.includes(x.originalDigest),
    );
    if (refs.length < 2) return;
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(refs.map((x) => x.originalDigest)))
      .digest("hex");
    if (fingerprint === patterns?.fingerprint) return;
    const current = () => active() && this.candidates.current === state;
    const pair = await this.patternIndex.find(catalog, refs, current);
    if (!pair || !current()) return;
    await this.candidates.run(async (next) => {
      if (!current() || !next.recovery) return;
      next.recovery.patterns = { fingerprint, pair, used };
      await this.candidates.save(next);
    });
  }
  private trackOffer(state: CandidateState, request: SynthesisRequest) {
    const work = this.engine.checkpoint(request.ticket);
    if (!work) throw Error("Memory offer superseded");
    if (!work.historical) {
      state.offeredThrough = work.refs.at(-1)!.at;
      // A live prompt can win the race with historical ranking. Claim these
      // sources once, leaving only the durable retry path responsible for them.
      const hashes = work.refs.map((r) => r.originalDigest);
      state.reviewedSources = [...new Set([...(state.reviewedSources ?? []), ...hashes])].slice(
        -96,
      );
      const patterns = state.recovery?.patterns;
      if (patterns?.pair.some((h) => hashes.includes(h))) patterns.pair = [];
    }
    state.lastOffer = work.issued;
    state.outstanding = [...(state.outstanding ?? []).filter((x) => x.id !== work.id), work].slice(
      -12,
    );
  }

  private pendingWork(work: SynthesisWork, snapshot: OwnerMemorySnapshot) {
    return (
      work.attempts < 3 &&
      work.revision === snapshot.revision &&
      (work.historical || work.refs.every((r) => this.now() - r.at < EVIDENCE_TTL_MS))
    );
  }

  private retryOffer(
    state: CandidateState,
    agentId: string,
    snapshot: OwnerMemorySnapshot,
    active: () => boolean,
    ids: string[],
  ) {
    const catalog = this.catalog;
    if (!catalog || !state.outstanding?.length) return;
    const now = this.now();
    for (const work of state.outstanding) {
      if (
        !this.pendingWork(work, snapshot) ||
        now - work.issued < (work.attempts === 1 ? 300000 : 1800000)
      )
        continue;
      if (!work.refs.every((r) => ids.includes(r.agentId))) continue;
      const valid = () =>
        active() && !this.closed && catalog.admittedExcerpts(work.refs).length === work.refs.length;
      const facts = catalog.admittedExcerpts(work.refs);
      if (facts.length !== work.refs.length) {
        work.attempts = 3;
        continue;
      }
      const request = this.engine.reissue(work, agentId, snapshot, facts, valid);
      if (!request) continue;
      work.attempts++;
      state.lastOffer = work.issued = now;
      return request;
    }
  }

  private scopedGaps(ids: string[], after: number) {
    return (this.candidates.current?.gaps ?? []).filter((g) =>
      g.refs.every((r) => ids.includes(r.agentId) && r.at > after),
    );
  }
  private gapSummary(ids: string[], after: number, enabled = true, offset = 0) {
    if (!enabled) return { gapCount: 0, gaps: [] };
    const gaps = this.scopedGaps(ids, after);
    return {
      gapCount: gaps.length,
      gaps: gaps.slice(offset, offset + 12).map((g) => ({
        id: g.id,
        provider: g.provider,
        reason: g.reason,
        failureKind: g.failureKind,
        from: new Date(g.refs[0]!.at).toISOString(),
        to: new Date(g.refs.at(-1)!.at).toISOString(),
      })),
    };
  }
  private async markGap(
    work: SynthesisWork,
    provider: string,
    reason: "pending" | "failed" | "empty" | "invalid" | undefined,
    active: () => boolean,
    kind?: ReturnType<typeof failureKind>,
  ) {
    await this.candidates.run(async (state) => {
      if (!active() || this.closed) return;
      const snapshot = await this.currentSnapshot();
      if (
        !snapshot.enabled ||
        !active() ||
        (!state.gaps?.some((g) => g.id === work.id) &&
          !state.outstanding?.some((w) => w.id === work.id))
      )
        return;
      state.outstanding = state.outstanding?.filter((w) => w.id !== work.id);
      state.gaps = (state.gaps ?? []).filter((g) => g.id !== work.id);
      if (reason) state.gaps.push({ ...work, provider, reason, failureKind: kind });
      if (reason === "pending") state.lastOffer = this.now();
      await this.candidates.save(state);
    });
  }
  private async generateNote(
    agentId: string,
    request: SynthesisRequest,
    work: SynthesisWork,
    active: () => boolean,
    generate: import("./memory-provider.js").BoundGenerator,
  ) {
    const valid = () => active() && !this.closed && this.engine.owns(agentId, request.ticket);
    const trace = new MemoryTrace(
      work.attempts > 1 ? "retry" : "generation",
      generate.provider,
      work.attempts,
    );
    trace.data.inputs = request.evidence.length;
    this.activeNotes++;
    try {
      await this.markGap(work, generate.provider, "pending", active);
      let reason: "failed" | "empty" | "invalid" | undefined = "failed";
      let kind: ReturnType<typeof failureKind> | undefined;
      try {
        trace.data.stage = "generate";
        const output = await generate(request, valid, trace);
        if (!valid()) {
          trace.data.result = "unavailable";
          return "unavailable" as const;
        }
        if (!output || (output.action !== "skip" && !output.observation?.trim())) {
          reason = "empty";
          trace.data.result = "empty";
          return "pending" as const;
        }
        trace.data.stage = "validate";
        trace.data.proposed = Number(output.action !== "skip");
        const result = await this.resolveSynthesis(agentId, { ...output, ticket: request.ticket });
        trace.data.saved = Number(result.saved);
        trace.data.result = result.saved ? "saved" : "skipped";
        reason = undefined;
        return result.saved ? ("saved" as const) : ("skipped" as const);
      } catch (error) {
        if (error instanceof SynthesisSkipped) {
          reason = "invalid";
          trace.invalid(error.message);
        } else {
          kind = failureKind(error);
          trace.data.failureKind = kind;
          trace.fail(error);
        }
        return "pending" as const;
      } finally {
        this.engine.release(request.ticket);
        await this.diagnostics.record(trace);
        await this.markGap(work, generate.provider, reason, active, kind);
      }
    } finally {
      this.activeNotes--;
    }
  }
  private async retryGap(
    agentId: string,
    ids: string[],
    active: () => boolean,
    gapId: string | undefined,
    generate?: import("./memory-provider.js").BoundGenerator,
  ) {
    const unavailable = { status: "unavailable" as const };
    const catalog = this.catalog;
    if (!catalog || !generate || !gapId) return unavailable;
    const work = await this.candidates.run(async (state) =>
      state.gaps?.find((g) => g.id === gapId),
    );
    const snapshot = await this.currentSnapshot();
    if (!work || !active() || !snapshot.enabled) return unavailable;
    if (work.provider !== generate.provider) return { status: "provider_mismatch" as const };
    const after = await this.recoveryBoundary(snapshot);
    if (!work.refs.every((r) => ids.includes(r.agentId) && r.at > after)) return unavailable;
    const facts = catalog.admittedExcerpts(work.refs);
    const valid = () =>
      active() && !this.closed && catalog.admittedExcerpts(work.refs).length === work.refs.length;
    const request = this.engine.reissue(
      { ...work, revision: snapshot.revision },
      agentId,
      snapshot,
      facts,
      valid,
    );
    if (!request) return unavailable;
    const retry = { ...work, issued: this.now(), attempts: Math.min(3, work.attempts + 1) };
    const status = await this.generateNote(agentId, request, retry, valid, generate);
    if (status === "saved") await this.refreshNetwork(active);
    return { status };
  }
  private async retryTransientGap(
    agentId: string,
    ids: string[],
    active: () => boolean,
    generate: import("./memory-provider.js").BoundGenerator,
  ) {
    const now = this.now();
    const snapshot = await this.currentSnapshot();
    const state = this.candidates.current;
    if (
      !state ||
      !snapshot.enabled ||
      !active() ||
      this.closed ||
      now - (state.lastOffer ?? 0) < 300000
    )
      return false;
    const gap = state.gaps?.find(
      (g) =>
        g.provider === generate.provider &&
        g.reason === "failed" &&
        (g.failureKind === "timeout" ||
          g.failureKind === "transport" ||
          g.failureKind === "rate_limit") &&
        this.pendingWork(g, snapshot) &&
        g.refs.every((r) => ids.includes(r.agentId)) &&
        now - g.issued >= (g.attempts === 1 ? 300000 : 1800000),
    );
    if (!gap) return false;
    return (await this.retryGap(agentId, ids, active, gap.id, generate)).status === "saved";
  }
  async consolidateLocally(
    agentId: string,
    active: () => boolean,
    ids: string[] = [agentId],
    generate?: import("./memory-provider.js").BoundGenerator,
  ) {
    if (!active() || this.closed) return false;
    if (
      generate?.reviewHistory &&
      progressOf(this.candidates.current?.backfill)?.phase === "pending"
    )
      return this.repairBatch(ids, active, generate, false);
    const request = await this.prepareSynthesis(agentId, await this.read(), active, ids, 15000);
    if (!request) return generate ? this.retryTransientGap(agentId, ids, active, generate) : false;
    const work = this.engine.checkpoint(request.ticket);
    if (generate && work)
      return (await this.generateNote(agentId, request, work, active, generate)) === "saved";
    try {
      return (await this.resolveSynthesis(agentId, localDecision(request))).saved;
    } catch (error) {
      if (!(error instanceof SynthesisSkipped)) throw error;
      if (work && active() && !this.closed) await this.acknowledge(work);
      return false;
    }
  }

  async prepareSynthesis(
    agentId: string,
    snapshot: OwnerMemorySnapshot,
    active: () => boolean,
    ids: string[] = [agentId],
    deadlineMs = 150,
  ) {
    if (!snapshot.enabled || !active()) return;
    return this.candidates.run(async (state) => {
      if (!active() || this.closed) return;
      if (state.lastOffer !== undefined && this.now() - state.lastOffer < 300000) return;
      const previous = state.outstanding?.length;
      const retry = this.retryOffer(state, agentId, snapshot, active, ids);
      if (state.outstanding)
        state.outstanding = state.outstanding.filter((x) => this.pendingWork(x, snapshot));
      if (previous !== state.outstanding?.length && !retry) await this.candidates.save(state);
      if (retry) {
        await this.candidates.save(state);
        return retry;
      }
      const live = await this.engine.prepare(agentId, snapshot, active, deadlineMs);
      if (live) {
        this.trackOffer(state, live);
        await this.candidates.save(state);
        return live;
      }
      if (!this.engine.canOfferHistory()) return;
      return this.offerRecovered(state, ids, agentId, snapshot, active);
    });
  }
  private async offerRecovered(
    state: CandidateState,
    ids: string[],
    agentId: string,
    snapshot: OwnerMemorySnapshot,
    active: () => boolean,
  ) {
    const progress = state.recovery,
      patterns = progress?.patterns,
      catalog = this.catalog;
    if (
      !active() ||
      !progress ||
      !patterns?.pair.length ||
      !catalog ||
      progress.after !== (await this.recoveryBoundary(snapshot))
    )
      return;
    const refs = this.patternRefs(state, ids, progress.after).filter((x) =>
      patterns.pair.includes(x.originalDigest),
    );
    const valid = () =>
      active() && !this.closed && refs.length === 2 && readEpisodes(catalog, refs).length === 2;
    const facts = readEpisodes(catalog, refs).map((x) => x.row);
    if (refs.length !== patterns.pair.length) return;
    patterns.used = [...patterns.used, ...patterns.pair].slice(-96);
    patterns.pair = [];
    const sourceKeys = new Set(refs.map((r) => JSON.stringify([r.agentId, r.messageId])));
    for (const note of snapshot.entries) {
      const prior = catalog.inference(note);
      if (prior?.evidence.some((e) => sourceKeys.has(JSON.stringify([e.agentId, e.messageId])))) {
        await this.candidates.save(state);
        return;
      }
    }
    const request = this.engine.offerHistory(agentId, snapshot, facts, valid);
    if (request) this.trackOffer(state, request);
    await this.candidates.save(state);
    return request;
  }
  async resolveSynthesis(agentId: string, input: Decision): Promise<{ saved: boolean }> {
    const room = [this, ...this.conversations.values()].find((memory) =>
      memory.engine.owns(agentId, input.ticket),
    );
    if (!room) throw new SynthesisSkipped("No pending observation for this lead");
    const work = room.engine.checkpoint(input.ticket);
    const result = await room.commitSynthesis(agentId, input);
    if (work) await room.acknowledge(work);
    return result;
  }
  private async acknowledge(work: SynthesisWork) {
    await this.candidates.run(async (state) => {
      if (!state.outstanding?.some((x) => x.id === work.id)) return;
      state.outstanding = state.outstanding.filter((x) => x.id !== work.id);
      await this.candidates.save(state);
    });
  }
  private async commitSynthesis(agentId: string, input: Decision) {
    const snapshot = await this.read();
    const validated = await this.engine.validate(agentId, input, snapshot);
    if (!validated) return { saved: false };
    const { key, text, prior, revision, active, inference } = validated;
    if (prior) {
      const old = this.catalog?.inference(prior);
      if (!old || prior.source.kind !== "conversation") return { saved: false };
      const fresh = inference.evidence.filter(
        (e) => !old.evidence.some((x) => x.agentId === e.agentId && x.messageId === e.messageId),
      );
      if (!fresh.length) return { saved: false };
      Object.assign(inference, support([...old.evidence, ...fresh]));
      if (prior.text === text) {
        if (active()) this.catalog?.rememberInference(prior, inference);
        return { saved: false };
      }
    }
    const latest = inference.evidence.at(-1)!;
    const result = await this.apply(
      { kind: "save", key, text, revision },
      active,
      { agentId: latest.agentId, messageId: latest.messageId },
      true,
      inference,
      true,
    );
    return { saved: result.revision > revision };
  }
  private readonly diagnostics: MemoryDiagnostics;
  private readonly file: string;
  private readonly candidates: MemoryCandidateStore;
  private readonly mapIndex: MemoryMapIndex;
  constructor(
    private readonly home: string,
    private readonly now: () => number = Date.now,
    private readonly catalog?: LocalMemoryCatalog,
  ) {
    this.diagnostics = new MemoryDiagnostics(home);
    this.engine = new ConversationConsolidator(this.now, this.catalog?.synthesisModel());
    this.file = join(home, "personal-memory-v1.json");
    this.candidates = new MemoryCandidateStore(
      home,
      this.engine,
      async () => {
        const snapshot = await this.read();
        return { enabled: snapshot.enabled, after: await this.recoveryBoundary(snapshot) };
      },
      catalog,
    );
    this.mapIndex = new MemoryMapIndex(
      catalog,
      () => this.currentSnapshot(),
      () => !this.closed,
    );
  }

  private readonly conversations = new Map<string, OwnerMemory>();
  forConversation(anchor: string) {
    const id = createHash("sha256").update(anchor).digest("hex");
    let memory = this.conversations.get(id);
    if (!memory) {
      memory = new OwnerMemory(
        join(this.home, "conversation-memory", id),
        this.now,
        this.catalog?.forConversation(id),
      );
      this.conversations.set(id, memory);
    }
    return memory;
  }

  indexedConversations() {
    const scopes = this.catalog?.conversationScopes();
    return (anchor: string) => {
      const id = createHash("sha256").update(anchor).digest("hex");
      return this.conversations.has(id) || !!scopes?.has(id);
    };
  }
  rankAcross(
    query: string,
    notes: { anchor: string; entry: OwnerMemorySnapshot["entries"][number] }[],
  ) {
    return this.catalog?.recallLinked(
      query,
      notes.map(({ anchor, entry }) => ({
        scope: anchor ? createHash("sha256").update(anchor).digest("hex") : "",
        entry,
      })),
    );
  }
  isAging(entry: OwnerMemorySnapshot["entries"][number]) {
    return (
      notebookInsights([entry], (e) => this.catalog?.inference(e), this.now())[0]?.strength ===
      "aging"
    );
  }
  async reconcileMap(active: () => boolean) {
    const catalog = this.catalog;
    const allowed = () => !this.closed && active();
    if (!catalog || !allowed()) return;
    await this.mapIndex.settled();
    const enabled = await this.withWriter(async () => {
      const snapshot = await this.loadLocked();
      if (!allowed() || !snapshot.enabled) return false;
      const health = catalog.notebookHealth(snapshot);
      if (health.stale && !catalog.personal(snapshot)) throw Error("Memory index repair failed");
      if (health.stale || health.missingVectors) this.mapIndex.invalidate();
      return true;
    });
    if (enabled) await this.refreshNetwork(allowed);
  }
  refreshNetwork(active: () => boolean) {
    return this.mapIndex.refresh(active);
  }
  private recoveryPreview(initial: OwnerMemorySnapshot, key?: string) {
    if (!key) return {};
    const entry = key && initial.entries.find((e) => e.key === key && !isLegacyMemoryTopic(e));
    const previous = entry ? this.catalog?.previousInference(entry) : undefined;
    const safe = (text: string) => !containsCredential(text) && !credentialLabel(text);
    if (!entry || !previous || !safe(entry.text) || !safe(previous)) return { restorable: false };
    return { restorable: true, current: entry.text, previous };
  }
  private async inspectNotebook(
    initial: OwnerMemorySnapshot,
    allowed: () => boolean,
    key?: string,
  ) {
    const recovery = await this.candidates.run(async (state) => state.recovery);
    const diagnostics = await this.diagnostics.recent();
    if (!allowed() || (await this.currentSnapshot()).revision !== initial.revision || !allowed())
      return { status: "unavailable" as const };
    return {
      status: "inspected" as const,
      ...diagnostics,
      ...this.historyReport(),
      revision: initial.revision,
      legacy: initial.entries.filter(isLegacyMemoryTopic).length,
      examined: recovery?.examined ?? 0,
      ruleCandidates: recovery?.eligible ?? 0,
      ruleSaved: recovery?.saved ?? 0,
      experiences: recovery?.episodes?.length ?? 0,
      conflicts: recovery?.groups.filter((g) => g.conflict).length ?? 0,
      semantic: this.mapIndex.has(initial.revision),
      ...networkSummary(initial.entries, this.insights(initial)),
      ...this.recoveryPreview(initial, key),
    };
  }
  private async restoreNote(
    initial: OwnerMemorySnapshot,
    allowed: () => boolean,
    { key, revision }: MemoryMaintenance,
  ) {
    if (!key || revision !== initial.revision) return { status: "stale" as const };
    const entry = initial.entries.find((e) => e.key === key && !isLegacyMemoryTopic(e));
    const prior = entry && this.catalog?.previousInference(entry);
    if (!prior || containsCredential(prior) || credentialLabel(prior))
      return { status: "unavailable" as const };
    const restored = await this.apply({ kind: "save", key, text: prior, revision }, allowed);
    await this.forgetCandidates(allowed, key);
    await this.refreshNetwork(allowed);
    return { status: "restored" as const, revision: restored.revision };
  }
  async organize(
    agentId: string,
    ids: string[],
    active: () => boolean,
    input: MemoryMaintenance = {},
    generate?: import("./memory-provider.js").BoundGenerator,
  ) {
    const allowed = () => !this.closed && active();
    if (!allowed() || !ids.includes(agentId)) return { status: "unavailable" as const };
    const initial = await this.currentSnapshot();
    if (!initial.enabled) return { status: "disabled" as const };
    if (!allowed()) return { status: "unavailable" as const };
    const { action, key, revision } = input;
    if (action === "retry") return this.retryGap(agentId, ids, allowed, input.gapId, generate);
    if (action === "inspect") {
      const after = await this.recoveryBoundary(initial);
      const result = await this.inspectNotebook(initial, allowed, key);
      return result.status === "inspected"
        ? { ...result, ...this.gapSummary(ids, after, true, input.offset) }
        : result;
    }
    if (action === "restore") return this.restoreNote(initial, allowed, input);
    if (key !== undefined || revision !== undefined) throw Error("Unexpected memory target");
    if (action === "repair") {
      if (!this.catalog) return { status: "unavailable" as const };
      if (this.recovering) await this.recovering;
      await this.mapIndex.settled();
      const current = await this.currentSnapshot();
      if (!allowed() || !current.enabled) return { status: "unavailable" as const };
      // Repair also covers missing index rows when no note text changed.
      this.indexSnapshot(current);
      this.mapIndex.invalidate();
    }
    return this.finishMaintenance(agentId, ids, allowed, action, generate);
  }
  historyDraining = false;
  private requestedRepair = false;
  private batch?: { total: number; done: number; unresolved: number };
  async retryFailedGaps(
    agentId: string,
    ids: string[],
    active: () => boolean,
    generate: import("./memory-provider.js").BoundGenerator,
  ) {
    const snapshot = await this.currentSnapshot();
    if (!snapshot.enabled || !active() || !ids.includes(agentId)) return false;
    const after = await this.recoveryBoundary(snapshot);
    if (!this.candidates.current) await this.candidates.run(async () => undefined);
    const queue = this.scopedGaps(ids, after)
      .filter((g) => g.reason === "failed")
      .map((g) => ({ id: g.id, provider: g.provider }));
    if (!queue.length) return false;
    const batch = { total: queue.length, done: 0, unresolved: 0 };
    this.batch = batch;
    for (const item of queue) {
      if (this.closed || !active()) return false;
      if (item.provider !== generate.provider) {
        batch.unresolved++;
        batch.done++;
        continue;
      }
      try {
        const result = await this.organize(
          agentId,
          ids,
          active,
          { action: "retry", gapId: item.id },
          generate,
        );
        if (result.status !== "saved" && result.status !== "skipped") batch.unresolved++;
      } catch {
        batch.unresolved++;
      }
      batch.done++;
    }
    return true;
  }
  private activeNotes = 0;
  private repairError = false;
  get repairBusy() {
    return (
      this.activeNotes > 0 || this.requestedRepair || this.repairingHistory || this.historyDraining
    );
  }
  requestRepair(work: () => Promise<boolean>) {
    if (this.closed || this.repairBusy) return false;
    this.requestedRepair = true;
    this.batch = undefined;
    this.repairError = false;
    void Promise.resolve()
      .then(work)
      .then(
        (ok) => {
          this.repairError = !ok;
          return ok;
        },
        () => {
          this.repairError = true;
          return false;
        },
      )
      .finally(() => {
        this.requestedRepair = false;
      });
    return true;
  }
  async repairStatus(ids: string[]) {
    const snapshot = await this.currentSnapshot();
    if (!snapshot.enabled) return { gaps: undefined, repair: undefined };
    if (!this.candidates.current) await this.candidates.run(async () => undefined);
    const after = await this.recoveryBoundary(snapshot);
    const job = this.candidates.current?.backfill;
    const report =
      job?.after === after && job.scopes.every((s) => ids.includes(s.agent))
        ? progressOf(job)
        : undefined;
    return {
      ...this.gapSummary(ids, after),
      repair: {
        ...this.repairCounts(report),
        failedGaps: this.scopedGaps(ids, after).filter((g) => g.reason === "failed").length,
        batch: this.batch && { ...this.batch },
      },
    };
  }
  private repairCounts(report: ReturnType<typeof progressOf>) {
    return {
      running: this.repairBusy,
      error: this.repairError,
      phase: report?.phase ?? ("not_started" as const),
      total: report?.total ?? 0,
      scanned: report?.scanned,
      processed: report?.processed ?? 0,
      remaining: report?.remaining ?? 0,
      reviewed: report?.reviewed ?? 0,
      excluded: report?.excluded ?? 0,
      saved: (report?.created ?? 0) + (report?.merged ?? 0),
      failed: report?.failedBatches ?? 0,
    };
  }
  private repairingHistory = false;
  async repairBatch(
    ids: string[],
    active: () => boolean,
    generate: import("./memory-provider.js").BoundGenerator,
    start: boolean,
  ) {
    const catalog = this.catalog,
      review = generate.reviewHistory;
    if (this.repairingHistory || !catalog || !review || !active() || this.closed) return false;
    this.repairingHistory = true;
    try {
      const initial = await this.currentSnapshot();
      if (!initial.enabled) return false;
      const after = await this.recoveryBoundary(initial);
      const current = () => !this.closed && active();
      const job = await this.candidates.run(async (state) => {
        if (!current()) return;
        const prior = state.backfill;
        if (!start) return prior?.after === after && !prior.paused ? prior : undefined;
        const next = beginHistory(catalog, ids, generate.provider, after);
        if (
          prior?.after === after &&
          prior.provider !== generate.provider &&
          (progressOf(prior)?.remaining || prior.deferred?.length)
        ) {
          prior.paused = "provider_mismatch";
          await this.candidates.save(state);
          return;
        }
        if (prior?.after === after && prior.policyVersion === next.policyVersion) {
          resumeHistory(prior, next, catalog, initial);
        }
        state.backfill = next;
        await this.candidates.save(state);
        return structuredClone(next);
      });
      if (!job || !current() || !progressOf(job)?.remaining) return false;
      const count = job.created + job.merged;
      const trace = new MemoryTrace("history", generate.provider, job.retrying?.length ? 2 : 1);
      try {
        await reviewBatch(job, {
          trace,
          catalog,
          ids,
          active: current,
          provider: generate.provider,
          review,
          read: () => this.currentSnapshot(),
          retire: async (snapshot, key, valid) => {
            const result = await this.apply(
              { kind: "remove", key, revision: snapshot.revision },
              valid,
              undefined,
              true,
              undefined,
              true,
            );
            return result.revision > snapshot.revision;
          },
          save: async (snapshot, note, inference, valid) => {
            const { agentId, messageId } = inference.evidence.at(-1)!;
            trace.data.stage = "persist";
            const result = await this.apply(
              { kind: "save", key: note.key, text: note.text, revision: snapshot.revision },
              valid,
              { agentId, messageId },
              true,
              inference,
              true,
            );
            trace.data.stage = "validate";
            return result.revision > snapshot.revision;
          },
        });
      } catch (error) {
        trace.fail(error);
        trace.data.failureKind = job.failureKind = failureKind(error);
        job.paused = "failed";
      }
      finishReview(job, trace);
      await this.diagnostics.record(trace);
      await this.candidates.run(async (state) => {
        const latest = await this.currentSnapshot();
        if (
          !current() ||
          !latest.enabled ||
          !state.backfill ||
          after !== (await this.recoveryBoundary(latest))
        )
          return;
        state.backfill = job;
        await this.candidates.save(state);
      });
      return job.created + job.merged > count;
    } finally {
      this.repairingHistory = false;
    }
  }
  private historyReport() {
    const history = this.historyProgress();
    return {
      history,
      historyStatus: history?.phase ?? "not_started",
      historyRemaining: history?.remaining,
    };
  }
  historyProgress() {
    return progressOf(this.candidates.current?.backfill);
  }
  private async auditEvidence(
    snapshot: OwnerMemorySnapshot,
    ids: string[],
    allowed: () => boolean,
  ) {
    const catalog = this.catalog;
    if (!catalog) return;
    const scope = new Set(ids);
    let checked = 0,
      verified = 0,
      supportedNotes = 0,
      unsupportedNotes = 0;
    for (const entry of snapshot.entries) {
      if (entry.source.kind !== "conversation") continue;
      if ((supportedNotes + unsupportedNotes) % 32 === 0) {
        await new Promise<void>((resume) => setImmediate(resume));
        if (!allowed()) return;
      }
      const refs = catalog.inference(entry)?.evidence ?? [];
      const admitted = catalog.admittedExcerpts(
        refs.filter((ref) => scope.has(ref.agentId)),
        true,
      );
      checked += refs.length;
      verified += admitted.length;
      if (admitted.length) supportedNotes++;
      else unsupportedNotes++;
    }
    return { checked, verified, supportedNotes, unsupportedNotes };
  }
  private recoveryReport() {
    const progress = this.candidates.current?.recovery;
    return {
      examined: progress?.examined ?? 0,
      ruleSaved: progress?.saved ?? 0,
      ruleCandidates: progress?.eligible ?? 0,
      experiences: progress?.episodes?.length ?? 0,
    };
  }
  private async finishMaintenance(
    agentId: string,
    ids: string[],
    allowed: () => boolean,
    action?: "repair",
    generate?: import("./memory-provider.js").BoundGenerator,
  ) {
    await this.recoverHistory(ids, allowed, action === "repair");
    await this.consolidateCandidates("conversation", allowed, agentId);
    const synthesized =
      action === "repair" && generate?.reviewHistory
        ? await this.repairBatch(ids, allowed, generate, true)
        : await this.consolidateLocally(agentId, allowed, ids, generate);
    await this.refreshNetwork(allowed);
    const snapshot = await this.currentSnapshot();
    if (!allowed() || !snapshot.enabled) return { status: "unavailable" as const };
    const evidenceAudit =
      action === "repair" ? await this.auditEvidence(snapshot, ids, allowed) : undefined;
    if (!allowed() || (await this.currentSnapshot()).revision !== snapshot.revision || !allowed())
      return { status: "unavailable" as const };
    return {
      status: "organized" as const,
      ...(evidenceAudit ? { evidenceAudit } : {}),
      synthesized,
      ...this.historyReport(),
      gapCount: this.gapSummary(ids, await this.recoveryBoundary(snapshot)).gapCount,
      revision: snapshot.revision,
      ...(action === "repair" ? this.recoveryReport() : {}),
      semantic: this.mapIndex.has(snapshot.revision),
      ...networkSummary(snapshot.entries, this.insights(snapshot)),
    };
  }
  private insights(snapshot: OwnerMemorySnapshot, showHistory = false) {
    return notebookInsights(
      snapshot.entries,
      (entry) => this.catalog?.inference(entry),
      this.now(),
      this.mapIndex.linksFor(snapshot.revision),
    ).map((info, i) => {
      const previous =
        showHistory && info.evidence
          ? this.catalog?.previousInference(snapshot.entries[i])
          : undefined;
      return previous ? Object.assign(info, { previous }) : info;
    });
  }

  private recovering?: Promise<void>;
  private closed = false;
  // Background work is scoped by the same conversation resolver as capture.
  recoverHistory(ids: string[], authorize: () => boolean, repair = false): Promise<void> {
    if (repair && this.recovering)
      return this.recovering.then(() =>
        authorize() && !this.closed ? this.recoverHistory(ids, authorize, true) : undefined,
      );
    if (this.recovering) return this.recovering;
    const active = () => !this.closed && authorize();
    this.recovering = this.runRecovery([...new Set(ids)], active, repair).finally(() => {
      this.recovering = undefined;
    });
    return this.recovering;
  }
  private async runRecovery(ids: string[], active: () => boolean, repair: boolean) {
    const catalog = this.catalog;
    if (!catalog || !ids.length) return;
    let checked = false;
    while (active()) {
      await new Promise<void>((resume) => setImmediate(resume));
      if (!active()) return;
      const more = await this.candidates.run(async (state) => {
        const snapshot = await this.read();
        if (!snapshot.enabled || !active()) return false;
        const after = await this.recoveryBoundary(snapshot);
        catalog.setReceipts(state.legacyReceipts ?? [], after);
        // Restart once inside the serialized operation, even if an incremental scan
        // raced with repair. A later background scan never gains repair privileges.
        const previous = repair && !checked ? initialRecovery(after) : state.recovery;
        if (
          previous &&
          repair &&
          !checked &&
          state.recovery?.after === after &&
          state.recovery.patterns
        )
          previous.patterns = { fingerprint: "", pair: [], used: state.recovery.patterns.used };
        const progress = resumeRecovery(previous, after, ids, catalog, !checked);
        checked = true;
        const current = () => active() && snapshot.enabled;
        const status = scanHistory(progress, ids, catalog, repair);
        if (status === "idle" && state.recovery === progress) return false;
        if (
          status === "ready" &&
          !(await this.saveRecovered(progress, snapshot, ids, catalog, current, repair))
        )
          return false;
        state.recovery = progress;
        if (current()) await this.candidates.save(state);
        return status === "more";
      });
      if (!more) break;
    }
    if (active() && (await this.currentSnapshot()).enabled) await this.stagePatterns(ids, active);
  }
  private async saveRecovered(
    progress: NonNullable<CandidateState["recovery"]>,
    snapshot: OwnerMemorySnapshot,
    ids: string[],
    catalog: LocalMemoryCatalog,
    current: () => boolean,
    repair: boolean,
  ) {
    for (const group of progress.groups) {
      if (group.conflict || !group.refs.length || !group.refs.every((r) => ids.includes(r.agentId)))
        continue;
      const latest = await this.read();
      if (
        !current() ||
        !latest.enabled ||
        (latest.recoveryAfter !== snapshot.recoveryAfter && latest.recoveryAfter !== progress.after)
      )
        return false;
      const prior = latest.entries.find((n) => n.key.toLowerCase() === group.key.toLowerCase());
      if (prior && prior.source.kind !== "conversation") continue;
      const signals = verifiedSignals(
        group,
        catalog.admittedExcerpts(group.refs, repair),
        inferAutomaticOwnerPreferences,
      );
      if (!signals.length) continue;
      const last = signals.at(-1)!;
      if (prior) {
        const old = catalog.inference(prior);
        if (old && prior.text === last.text && current()) {
          const merged = support([...old.evidence, ...signals]);
          if (JSON.stringify(merged) !== JSON.stringify(old))
            catalog.rememberInference(prior, merged);
        }
        continue;
      }
      const result = await this.apply(
        { kind: "save", key: group.key, text: last.text, revision: latest.revision },
        current,
        { agentId: last.agentId, messageId: last.messageId },
        true,
        support(signals),
      );
      if (result.revision > latest.revision) progress.saved++;
    }

    return true;
  }

  async context(
    ids: string[],
    checkpoint?: { progress: string; nextStep: string; savedAt: string },
    reviewHistory = false,
  ) {
    const snapshot = await this.read();
    const after = await this.recoveryBoundary(snapshot);
    if (snapshot.enabled)
      await boundedRecall(
        this.refreshNetwork(() => !this.closed),
        250,
      );
    if (snapshot.enabled && !this.candidates.current)
      await this.candidates.run(async () => undefined);
    const review =
      reviewHistory && snapshot.enabled && this.catalog
        ? historyReview(
            await this.catalog.historyRows(ids, after, snapshot.entries.length > 0),
            snapshot.entries,
            after,
            inferAutomaticOwnerPreferences,
          )
        : undefined;
    const pending = await this.candidates.run(
      async (state) =>
        new Set(state.evidence.filter((e) => e.at > this.now() - EVIDENCE_TTL_MS).map((e) => e.key))
          .size + (state.outstanding ?? []).filter((x) => this.pendingWork(x, snapshot)).length,
    );
    if (reviewHistory && (await this.currentSnapshot()).revision !== snapshot.revision)
      throw Error("Memory changed during review. Reload and try again.");
    checkpoint = visibleCheckpoint(snapshot.enabled, checkpoint, after);
    const history = (snapshot.enabled
      ? this.catalog?.conversationHistory(ids, after)
      : undefined) ?? { episodes: [], compactions: [] };
    return {
      pending,
      ...(await this.repairStatus(ids)),
      ...(this.candidates.current?.recovery && this.candidates.current.recovery.after === after
        ? {
            recovery: {
              experiences: new Set(
                [
                  ...(this.candidates.current.recovery.episodes ?? []),
                  ...(this.candidates.current.recentEpisodes ?? []),
                ]
                  .filter((e) => ids.includes(e.agentId) && e.at > after)
                  .map((e) => e.originalDigest),
              ).size,
              examined: this.candidates.current.recovery.examined,
              eligible: this.candidates.current.recovery.eligible,
              saved: this.candidates.current.recovery.saved,
              conflicts: this.candidates.current.recovery.groups.filter((g) => g.conflict).length,
            },
          }
        : {}),
      insights: this.insights(snapshot, true),
      ...(review ? { review } : {}),
      ...history,
      ...(checkpoint
        ? {
            checkpoint: {
              progress: checkpoint.progress,
              nextStep: checkpoint.nextStep,
              savedAt: checkpoint.savedAt,
            },
          }
        : {}),
    };
  }

  close() {
    this.closed = true;
    this.patternIndex.clear();
    this.engine.clear();
    for (const room of this.conversations.values()) {
      room.closed = true;
      room.patternIndex.clear();
      room.engine.clear();
    }
    this.catalog?.close();
  }

  async readHandoff(agentId: string, sessionId: string, checkpoint?: WorkRecall["checkpoint"]) {
    const snapshot = await this.read();
    if (!snapshot.enabled || !this.catalog || this.closed) return;
    return handoffContext(
      this.catalog,
      { agentId, sessionId, checkpoint },
      await this.recoveryBoundary(snapshot),
    );
  }
  async recallWork(input: WorkRecall, snapshot: OwnerMemorySnapshot, cues?: DialogueCue[]) {
    if (!snapshot.enabled || !this.catalog) return;
    if (!this.candidates.current) await this.candidates.run(async () => undefined);
    return workRecall(this.catalog, input, await this.recoveryBoundary(snapshot), cues);
  }
  async recallExperience(query: string, ids: string[], snapshot: OwnerMemorySnapshot) {
    if (!snapshot.enabled || !this.catalog) return;
    if (!this.candidates.current) await this.candidates.run(async () => undefined);
    const state = this.candidates.current;
    const after = await this.recoveryBoundary(snapshot);
    const items = [...(state?.recentEpisodes ?? []), ...(state?.recovery?.episodes ?? [])].filter(
      (r) => r.at > after && ids.includes(r.agentId),
    );
    const related = relatedEpisodes(query, items);
    if (!related.length) return;
    const rows = this.catalog.admittedExcerpts(related);
    const matches: Array<{ text: string; at: number; assistantReply?: string }> = [];
    for (const ref of related) {
      const row = rows.find((x) => x.agentId === ref.agentId && x.messageId === ref.messageId);
      if (
        row &&
        row.text !== query &&
        experience(row) &&
        !matches.some((m) => m.text === row.text)
      ) {
        const reply = cleanWorkText(this.catalog.episodeReply(ref));
        matches.push({
          text: row.text,
          at: row.at,
          ...(reply ? { assistantReply: memoryExcerpt(reply, 160) } : {}),
        });
      }
      if (matches.length === 3) break;
    }
    // Keep the closest decision first and include potential corrections with timestamps.
    const [first, ...relatedHistory] = matches;
    if (first) return relatedHistory.length ? { ...first, relatedHistory } : first;
  }
  async recallTurn(input: WorkRecall) {
    const first = await this.readTurn(input);
    return first ?? this.readTurn(input);
  }

  private async readTurn(input: WorkRecall) {
    const initial = await this.currentSnapshot();
    const cues: DialogueCue[] = [];
    const work = await this.recallWork(input, initial, cues).catch(() => undefined);
    const query = continuationQuery(input.query, work, cues);
    const recalled = await this.recall(query);
    if (initial.revision !== recalled.snapshot.revision) return;
    return { ...recalled, work, query };
  }
  async recall(query: string) {
    const snapshot = await this.currentSnapshot();
    if (!snapshot.enabled || !this.catalog || !snapshot.entries.length)
      return { snapshot: structuredClone(snapshot), insights: undefined };
    const similarities = await this.catalog.recallPersonal(query, snapshot);
    const latest = await this.read();
    if (
      similarities &&
      latest.revision === snapshot.revision &&
      !this.mapIndex.has(latest.revision)
    ) {
      this.mapIndex.seed(latest, similarities.vectors);
    }
    return {
      snapshot: latest,
      insights: this.insights(latest),
      similarities: latest.revision === snapshot.revision ? similarities : undefined,
    };
  }

  private needsPageSweep = true;
  private indexEdit(
    operation: OwnerMemoryOperation,
    change: NotebookChange | undefined,
    value: OwnerMemorySnapshot,
  ) {
    if (operation.kind !== "save" && operation.kind !== "remove") return;
    this.catalog?.personalChange(
      normalizeMemoryKey(operation.key),
      change?.kind === "save" ? value.entries[change.index] : undefined,
    );
  }

  private indexSnapshot(snapshot: OwnerMemorySnapshot) {
    this.catalog?.personal(snapshot);
  }

  private loaded?: Promise<OwnerMemorySnapshot>;
  // Migrate once per cold load, serialized with edits made by any instance of this notebook.
  private async loadLocked(): Promise<OwnerMemorySnapshot> {
    if (this.loaded) return this.loaded;
    let snapshot = await loadNotebook(this.file);
    const entries = snapshot.entries.filter((entry) => !isLegacyMemoryTopic(entry));
    if (entries.length !== snapshot.entries.length) {
      // Pin the pre-migration boundary before rewriting a legacy file changes its mtime.
      const recoveryAfter = Math.floor(await this.recoveryBoundary(snapshot));
      snapshot = { ...snapshot, revision: snapshot.revision + 1, entries, recoveryAfter };
      this.needsPageSweep = !(await commitNotebook(
        this.file,
        snapshot,
        "rewrite",
        () => true,
        this.needsPageSweep,
      ));
    }
    this.indexSnapshot(snapshot);
    this.loaded = Promise.resolve(snapshot);
    return snapshot;
  }

  private async withWriter<T>(work: () => Promise<T>): Promise<T> {
    const previous = writers.get(this.file) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    writers.set(this.file, next);
    try {
      return await next;
    } finally {
      if (writers.get(this.file) === next) writers.delete(this.file);
    }
  }

  private currentSnapshot(): Promise<OwnerMemorySnapshot> {
    return this.loaded ?? this.withWriter(() => this.loadLocked());
  }

  async read(): Promise<OwnerMemorySnapshot> {
    return structuredClone(await this.currentSnapshot());
  }

  async lastChangedAt(): Promise<string | undefined> {
    // This exact file is only rewritten for a successful memory-store change.
    const info = await stat(this.file).catch(() => undefined);
    return info?.isFile() && Number.isFinite(info.mtimeMs) ? info.mtime.toISOString() : undefined;
  }

  excludeNonOwner(agent: string, message: string) {
    this.catalog?.excludeNonOwner(agent, message);
  }

  async captureFromConversation(
    message: string,
    authorize: () => boolean,
    source: CaptureSource,
  ): Promise<boolean> {
    if (!authorize() || !source.messageId) return false;
    message = decisionExcerpt(message) ?? message;
    const fact = personalFact(message);
    if (!fact && (credentialLabel(message) || containsCredential(message))) return false;
    const candidates = fact ? [fact] : inferAutomaticOwnerPreferences(message);
    const { agentId, messageId } = source;
    return this.candidates.run(async (state) => {
      const snapshot = await this.read();
      if (!snapshot.enabled || !authorize()) return false;
      const now = this.now();
      const episode = experience({ text: message, at: now, agentId, messageId });
      if (
        episode &&
        !state.recentEpisodes?.some((x) => x.agentId === agentId && x.messageId === messageId)
      )
        state.recentEpisodes = [...(state.recentEpisodes ?? []), episode].slice(-128);
      const previous = state.evidence.filter((item) => item.at > now - EVIDENCE_TTL_MS);
      if (!candidates.length) {
        this.engine.observe({ agentId, messageId, at: now, text: message });
        this.engine.stage(snapshot);
        if ((episode || this.engine.references().at(-1)?.messageId === messageId) && authorize())
          await this.candidates.save(state);
        return false;
      }
      const fresh = candidates.filter(
        (candidate) =>
          !previous.some(
            (item) =>
              item.key === candidate.key &&
              item.agentId === agentId &&
              item.messageId === messageId,
          ),
      );
      if (!fresh.length) return false;
      state.evidence = [
        ...previous,
        ...fresh.map((item) => ({
          key: item.key,
          text: item.text,
          variant: item.variant,
          agentId,
          messageId,
          at: now,
        })),
      ].slice(-EVIDENCE_CAP);
      if (!authorize()) return false;
      await this.candidates.save(state);
      return true;
    });
  }

  async forgetCandidates(accept: () => boolean, key?: string): Promise<void> {
    await this.candidates.run(async (state) => {
      if (!accept()) return;
      this.engine.clear();
      this.patternIndex.clear();
      state.backfill = undefined;
      await this.diagnostics.clear();
      state.reviewedSources = undefined;
      state.outstanding = undefined;
      const current = await this.currentSnapshot();
      const after = await this.recoveryBoundary(current);
      state.gaps =
        key && current.enabled
          ? state.gaps?.filter(
              (g) =>
                g.refs.every((r) => r.at > after) &&
                !g.related.some((k) => k.toLowerCase() === key.toLowerCase()),
            )
          : undefined;
      state.lastOffer = undefined;
      state.offeredThrough = undefined;
      state.recovery = undefined;
      state.legacyReceipts = [];
      this.catalog?.setReceipts([], 0);
      state.recentEpisodes = undefined;
      const retained =
        key === undefined
          ? []
          : state.evidence.filter((item) => item.key.toLowerCase() !== key.trim().toLowerCase());
      state.evidence = retained;
      await this.candidates.save(state);
    });
  }

  /** Compaction only reviews already observed owner evidence, never provider summaries. */
  async consolidateCandidates(
    reason: "retrospective" | "compaction" | "conversation",
    active: () => boolean,
    agentId?: string,
  ): Promise<number> {
    if (!active()) return 0;
    return this.candidates.run(async (state) => {
      if (!state.evidence.length || !active() || !(await this.currentSnapshot()).enabled) return 0;
      const now = this.now();
      if (reviewTooSoon(reason, state.lastReviewAt, now)) return 0;
      const previous = state.evidence;
      state.evidence = previous.filter((item) => item.at > now - EVIDENCE_TTL_MS);
      if (reason === "retrospective") state.lastReviewAt = now;
      const groups = new Map<string, typeof state.evidence>();
      for (const item of state.evidence)
        groups.set(item.key, [...(groups.get(item.key) ?? []), item]);
      let saved = 0;
      for (const [key, items] of groups) {
        if (!active() || saved >= 3) break;

        if (!corroborated(items, reason, agentId)) continue;
        const outcome = await this.mergeEvidence(key, items, active);
        if (outcome === "stop") break;
        if (outcome === "wait") continue;
        if (outcome === "saved") saved++;
        // Consumed evidence cannot re-create a subsequently deleted memory.
        state.evidence = state.evidence.filter((item) => item.key !== key);
      }
      if (active() && (reason === "retrospective" || state.evidence.length !== previous.length))
        await this.candidates.save(state);
      return saved;
    });
  }

  private acceptInference(
    value: OwnerMemorySnapshot,
    index: number,
    inference?: Inference,
    verifiedSynthesis = false,
  ) {
    if (!value.enabled) return false;
    if (index < 0) return true;
    const prior = value.entries[index];
    if (verifiedSynthesis)
      return prior.source.kind === "conversation" && !!this.catalog?.inference(prior);
    return !!inference && canRevise(prior, inference, this.catalog?.inference(prior));
  }

  private persistInference(
    value: OwnerMemorySnapshot,
    operation: OwnerMemoryOperation,
    inference?: Inference,
  ) {
    if (!inference || operation.kind !== "save") return;
    const entry = value.entries.find((item) => item.key === operation.key);
    if (entry) this.catalog?.rememberInference(entry, inference);
  }

  private async mergeEvidence(
    key: string,
    items: CandidateState["evidence"],
    active: () => boolean,
  ) {
    const before = await this.read();
    const prior = before.entries.find((entry) => entry.key.toLowerCase() === key.toLowerCase());
    const last = items.at(-1)!;
    const text = synthesize(items, prior);
    if (!text) return "wait";
    let inference = support(items);
    let additive = false;
    if (prior) {
      const previous = this.catalog?.inference(prior);
      if (!previous) return "unchanged";
      if (prior.text === text) {
        const merged = support(
          [...previous.evidence, ...inference.evidence].sort((a, b) => a.at - b.at),
        );
        if (active() && merged.evidence.at(-1)!.at >= previous.evidence.at(-1)!.at)
          this.catalog?.rememberInference(prior, merged);
        return "unchanged";
      }
      // Controlled verification stages add to the existing list without replacing it.
      if (
        key === "Coding workflow" &&
        prior.source.kind === "conversation" &&
        /^(?:(?:빌드|배포|설치|업데이트) 전에 테스트를 먼저 확인하는 방식을 선호해요|변경을 적용하기 전에 검증을 먼저 하는 편을 선호해요|Prefer verification before |Prefer verifying changes before applying them across )/u.test(
          prior.text,
        ) &&
        items.every((item) => item.variant.startsWith("verify:")) &&
        text !== last.text
      ) {
        inference = support([...previous.evidence, ...items]);
        additive = true;
      } else if (!canRevise(prior, inference, previous)) return "wait";
    }
    const result = await this.apply(
      { kind: "save", key, text, revision: before.revision },
      active,
      { agentId: last.agentId, messageId: last.messageId },
      true,
      inference,
      additive,
    );
    if (!result.enabled || !active()) return "stop";
    return result.revision > before.revision ? "saved" : "unchanged";
  }

  async applyCommand(command: MemoryCommand, authorize: () => boolean, source: CaptureSource) {
    if (!authorize()) throw Error("A native owner connection is required");
    if ("restore" in command) {
      const snapshot = await this.read();
      const entry = snapshot.entries.find(
        (item) => item.key.toLowerCase() === command.restore.toLowerCase(),
      );
      const text = entry && this.catalog?.previousInference(entry);
      if (!entry || !text)
        throw Error("No earlier automatic version is available for this preference.");
      await this.apply(
        { kind: "save", key: entry.key, text, revision: snapshot.revision },
        authorize,
      );
      await this.forgetCandidates(authorize, entry.key);
      return;
    }
    await this.apply({ kind: "save", ...command }, authorize, source);
    await this.forgetCandidates(authorize, command.key);
  }

  private markRecoveryBoundary(value: OwnerMemorySnapshot, kind: string, verified = false) {
    if (verified && kind === "remove") return;
    if (kind === "toggle" || kind === "remove") value.recoveryAfter = this.now();
    else if (value.recoveryAfter === undefined)
      value.recoveryAfter = value.revision === 0 ? 0 : this.now();
  }

  private samePreference(prior: OwnerMemorySnapshot["entries"][number] | undefined, text: string) {
    return prior?.text === text && !this.catalog?.inference(prior);
  }

  async apply(
    operation: OwnerMemoryOperation,
    authorize: () => boolean,
    source?: CaptureSource,
    automaticallyCaptured = false,
    inference?: Inference,
    verifiedSynthesis = false,
  ): Promise<OwnerMemorySnapshot> {
    if (!authorize()) throw Error("A native owner connection is required");
    if (operation.kind === "retry-memory")
      throw Error("Use the active conversation for memory recovery");
    if (
      operation.kind === "proactive-read" ||
      operation.kind === "proactive-toggle" ||
      operation.kind === "proactive-dismiss" ||
      operation.kind === "proactive-public"
    )
      throw Error("Use the independent proactive store");
    if (operation.kind === "read") {
      const value = await this.read();
      if (!authorize()) throw Error("A native owner connection is required");
      return value;
    }
    return this.withWriter(async () => {
      if (!authorize()) throw Error("A native owner connection is required");
      const base = await this.loadLocked();
      const value = { ...base, entries: base.entries.slice() };
      if (!authorize()) throw Error("A native owner connection is required");
      if (operation.revision !== undefined && operation.revision !== value.revision)
        throw Error("Memory changed elsewhere. Reload before editing.");
      let change: NotebookChange | undefined;
      if (operation.kind === "toggle") {
        if (value.enabled === operation.enabled) return structuredClone(value);
        value.enabled = operation.enabled;
      } else {
        const key = normalizeMemoryKey(operation.key);
        const index = value.entries.findIndex(
          (entry) => entry.key.toLowerCase() === key.toLowerCase(),
        );
        if (
          automaticallyCaptured &&
          !this.acceptInference(value, index, inference, verifiedSynthesis)
        )
          return structuredClone(value);
        if (operation.kind === "remove") {
          if (index === -1) return structuredClone(value);
          change = { kind: "remove", index };
          value.entries.splice(index, 1);
        } else {
          const text = validatePreference(operation.text, key, automaticallyCaptured);
          if (automaticallyCaptured && !informativeObservation(key, text))
            return structuredClone(value);
          if (this.samePreference(value.entries[index], text)) return structuredClone(value);
          const entry = {
            key,
            text,
            updatedAt: new Date().toISOString(),
            source: source
              ? { kind: "conversation" as const, ...source }
              : { kind: "settings" as const },
          };
          change = { kind: "save", index: index === -1 ? value.entries.length : index };
          if (index === -1) value.entries.push(entry);
          else value.entries[index] = entry;
        }
      }
      // Retiring a superseded inference is not an owner deletion of history.
      this.markRecoveryBoundary(value, operation.kind, verifiedSynthesis);
      value.revision++;
      if (!authorize()) throw Error("A native owner connection is required");
      this.needsPageSweep = !(await commitNotebook(
        this.file,
        value,
        change,
        authorize,
        this.needsPageSweep,
      ).catch((error: unknown) => {
        this.loaded = undefined;
        throw error;
      }));
      this.loaded = Promise.resolve(value);
      this.indexEdit(operation, change, value);
      this.persistInference(value, operation, inference);
      return structuredClone(value);
    });
  }
}

function reviewTooSoon(reason: string, lastReviewAt: number | undefined, now: number) {
  return (
    reason === "retrospective" &&
    lastReviewAt !== undefined &&
    lastReviewAt !== 0 &&
    now - lastReviewAt < DAILY_REVIEW_GAP_MS
  );
}
function corroborated(items: CandidateState["evidence"], reason: string, agentId?: string) {
  if (reason === "compaction" && !items.some((item) => item.agentId === agentId)) return false;
  return items.length > 0 && !!synthesize(items);
}

function validatePreference(input: string, key: string, automatic = false) {
  if (
    containsCredential(key) ||
    containsCredential(input) ||
    (!automatic && (credentialLabel(key) || credentialLabel(input)))
  )
    throw Error("Do not save credential values");
  const text = input.trim();
  if (
    !text ||
    text.length > 600 ||
    /(?:-----BEGIN .*PRIVATE KEY-----|\b(?:sk-[a-zA-Z0-9_-]{20,}|gh[pousr]_[a-zA-Z0-9]{20,})\b)/iu.test(
      text,
    )
  )
    throw Error("Save a short preference, not a credential");

  return text;
}

function normalizeMemoryKey(input: string) {
  const key = input.normalize("NFKC").trim();
  if (!key || key.length > 60 || /[\p{Cc}\p{Cf}]/u.test(key))
    throw Error("Use a short memory name");

  return key;
}

function visibleCheckpoint<T extends { savedAt: string }>(
  enabled: boolean,
  value: T | undefined,
  after: number,
) {
  return enabled && value && Date.parse(value.savedAt) > after ? value : undefined;
}
