import {
  dailyOffer,
  dailyNotes,
  reviewInputs,
  type ReadTurns,
  type DailyOutput,
  type DailyTurn,
} from "./daily-review.js";
import { cleanWorkText } from "./work-memory.js";
import { isLegacyMemoryTopic } from "@getpaseo/protocol/memory-quality";
import type { Hit } from "./linked-memory.js";
import { TASK_IN_USE } from "../task-process-consumers.js";
import { eligibleExcerpt, originalDigest, type Decision } from "./memory-consolidation.js";
import {
  weeklyState,
  newWeek,
  weeklyOffer,
  habits,
  recordFeedback,
  decideWeek,
  type ReadFacts,
  type WeeklyOffer,
} from "./weekly-review.js";
import { containsCredential } from "./memory-facts.js";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  ProactiveSuggestionSchema,
  type OwnerMemorySnapshot,
  type ProactiveSuggestion,
} from "@getpaseo/protocol/messages";
import { writePrivateFileAtomic } from "../private-files.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CUE_LIMIT = 20;
const TOPIC_DEDUP_WINDOW = 7 * DAY;
const WINDOW = 3 * DAY;
const blockerFreshness = 3 * DAY;
const cueSchema = z
  .object({
    id: z.string().regex(/^[0-9a-f]{32}$/),
    title: z.string().max(160),
    due: z.number(),
    observed: z.number(),
    agentId: z.string().max(200),
    messageId: z.string().max(200).optional(),
  })
  .strict();
const persisted = z
  .object({
    enabled: z.boolean(),
    revision: z.number().int().nonnegative(),
    cues: z.array(cueSchema).max(CUE_LIMIT),
    dismissed: z.array(z.object({ id: z.string(), at: z.number() })).max(96),
    offered: z.array(z.object({ id: z.string(), at: z.number() })).max(96),
    nextOfferAt: z.number().optional(), // Legacy files only.
    memoryChecks: z
      .array(z.object({ id: z.string().length(32), at: z.number() }))
      .max(512)
      .optional(),
    notices: z
      .array(z.object({ id: z.string().length(32), at: z.number() }))
      .max(192)
      .optional(),
    starts: z.array(z.number()).max(3).optional(),
    weekly: weeklyState.optional(),
    reviewAnchor: z.string().min(1).max(200).optional(),
    reviewedAt: z.number().optional(),
    reviewed: z.array(z.string().length(32)).max(96).optional(),
    current: ProactiveSuggestionSchema.nullable(),
  })
  .strict();
type State = z.infer<typeof persisted>;
type Workspace = Pick<
  PersistedWorkspaceRecord,
  | "workspaceId"
  | "projectId"
  | "displayName"
  | "title"
  | "archivedAt"
  | "taskCompletion"
  | "workspacePurpose"
>;

const blank = (): State => ({
  enabled: false,
  revision: 0,
  cues: [],
  dismissed: [],
  offered: [],

  current: null,
});
const fingerprint = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
const safe = (text: string) =>
  !/https?:\/\/|@[\w.-]+|-----BEGIN|(?:sk-|gh[pousr]_|xox[baprs]-)[\w-]{12,}|(?:password|token|비밀번호|비밀키)\s*[:=]|\b\d{10,}\b/iu.test(
    text,
  );
const DATE = /\b(20\d{2})-(\d{2})-(\d{2})\b/u;
const MONTH_DAY = /(?:^|\s)(\d{1,2})월\s*(\d{1,2})일/u;
const RELATIVE = /오늘|내일|모레|\b(?:today|tonight|tomorrow)\b/iu;
const ACTION =
  /제출|신청|회신|제안|검토|준비|결제|예약|확인|등록|갱신|\b(?:submit|apply|reply|renew|review|prepare|confirm|register|book|deadline)\b/iu;
const INTENT = /해야|마감|기한|까지|기억|\b(?:i need to|i have to|deadline|must|due by|due on)\b/iu;
const CLOSED =
  /완료(?:했|됨|함)|마쳤|취소(?:했|됨)|해결(?:했|됨)|이미.{0,12}(?:제출|신청|회신)|\b(?:already (?:submitted|applied|replied)|completed|cancelled|canceled|resolved)\b/iu;

function safeLine(text: string): string | null {
  const line = text
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return line && safe(line) ? line.slice(0, 160) : null;
}
function dateLabel(time: number): string {
  const day = new Date(time);
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
}
function dueDate(text: string, observedAt: number): number | null {
  const match = DATE.exec(text);
  const local = new Date(observedAt);
  const end = (year: number, month: number, day: number) => {
    const time = new Date(year, month - 1, day, 23, 59, 59, 999);
    return time.getFullYear() === year && time.getMonth() === month - 1 && time.getDate() === day
      ? time.getTime()
      : null;
  };
  if (match) return end(Number(match[1]), Number(match[2]), Number(match[3]));
  const short = MONTH_DAY.exec(text);
  if (short) {
    const candidate = end(local.getFullYear(), Number(short[1]), Number(short[2]));
    if (candidate === null) return null;
    // Allow a December conversation to refer to next January, not to an old year.
    if (candidate < observedAt - DAY && local.getMonth() === 11 && Number(short[1]) === 1)
      return end(local.getFullYear() + 1, Number(short[1]), Number(short[2]));
    return candidate;
  }
  const relative = RELATIVE.exec(text)?.[0].toLowerCase();
  if (!relative) return null;
  const offset = relative === "모레" ? 2 : Number(/내일|tomorrow/u.test(relative));
  local.setDate(local.getDate() + offset);
  local.setHours(23, 59, 59, 999);
  return local.getTime();
}
function dayInUserRange(due: number, now: number): boolean {
  return due >= now && due <= now + WINDOW;
}

function normalizedTopic(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(DATE, " ")
    .replace(MONTH_DAY, " ")
    .replace(RELATIVE, " ")
    .replace(/\b20\d{2}-\d{2}-\d{2}\b|[\p{P}\p{S}]/gu, " ")
    .replace(
      /(?:까지|마감(?:일)?|기한|해야(?:\s*(?:돼|함|한다|해))?|완료(?:했어|했다|됨|함)?|취소(?:했어|했다|됨)?|해결(?:했어|했다|됨)?|이미|\b(?:i need to|i have to|deadline|due by|due on|completed|cancelled|resolved)\b)/giu,
      " ",
    )
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 160);
}

export function recognizeOwnerCue(text: string, now: number) {
  if (
    text.length > 1000 ||
    text.trimStart().startsWith("/") ||
    /[\r\n]|[?？]|["“”`]|https?:\/\//u.test(text)
  )
    return null;
  const title = safeLine(text);
  if (
    !title ||
    !ACTION.test(title) ||
    /(?:미정|할까|인 경우|가능하면|\b(?:might|maybe|tentative|if approved)\b)/iu.test(title)
  )
    return null;
  const topic = normalizedTopic(title);
  const key = topic.replace(/\s/g, "");
  if (key.length < 5) return null;
  if (CLOSED.test(title)) return { kind: "closed" as const, topic: key };
  const due = dueDate(title, now);
  if (!INTENT.test(title) || due === null || due < now || due > now + 30 * DAY) return null;
  return { kind: "pending" as const, topic: key, title, due };
}

interface Ranked {
  item: ProactiveSuggestion;
  rank: number;
}
const order = (a: Ranked, b: Ranked) => a.rank - b.rank || a.item.id.localeCompare(b.item.id);

export interface Initiative {
  anchor: string;
  id: string;
  reason: "deadline" | "blocked" | "memory";
  workspaceId?: string;
  coaching?: ReturnType<typeof habits>;
  title: string;
  date?: string;
  memory: OwnerMemorySnapshot;
  topics?: Array<{
    key: string;
    text: string;
    updatedAt: string;
    lead?: string;
    alsoSeenIn?: string[];
    aging?: boolean;
  }>;
  topicIds?: string[];
  publish?: (text: string) => Promise<string>;
  current: () => Promise<boolean>;
  reserve: (agentId?: string) => Promise<void>;
}
function eligible(state: State) {
  return state.enabled && !!state.reviewAnchor;
}
function reviewCandidate(
  state: State,
  memory: OwnerMemorySnapshot,
  references: Hit[],
  now: number,
) {
  const seen = new Set(state.reviewed);
  const cue = state.current;
  if (
    cue &&
    cue.reason !== "public-opportunity" &&
    !seen.has(cue.id) &&
    !containsCredential(cue.title)
  )
    return {
      id: cue.id,
      title: cue.title,
      reason: cue.reason,
      date: cue.dueDate,
      workspaceId: cue.source.kind === "workspace" ? cue.source.workspaceId : undefined,
    };
  // Linked deadlines stay in the private review path, never in the passive card store.
  const resolved = new Set(state.dismissed.map((d) => d.id));
  for (const ref of references.toSorted(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
  )) {
    const parsed = recognizeOwnerCue(ref.text, Date.parse(ref.updatedAt));
    if (!parsed) continue;
    const id = fingerprint("topic", parsed.topic);
    if (resolved.has(id) || seen.has(id)) continue;
    resolved.add(id);
    if (parsed.kind === "pending" && dayInUserRange(parsed.due, now))
      return {
        id,
        reason: "deadline" as const,
        title: parsed.title,
        date: dateLabel(parsed.due),
      };
  }
  return memoryCandidate(state, memory, references, now);
}
function memoryCandidate(
  state: State,
  memory: OwnerMemorySnapshot,
  references: Hit[],
  now: number,
) {
  // Deduplicate individual topics, not an entire notebook. New evidence is
  // eligible immediately. Revisit unchanged interests as the outside world changes.
  const checked = new Set(
    state.memoryChecks?.filter((c) => now - c.at < TOPIC_DEDUP_WINDOW).map((c) => c.id),
  );
  const notes: Array<{ key: string; text: string; updatedAt: string; reference?: Hit }> = [
    ...memory.entries.filter((entry) => !isLegacyMemoryTopic(entry)),
    ...references.map((reference) => ({
      key: reference.key,
      text: reference.text,
      updatedAt: reference.updatedAt,
      reference,
    })),
  ];
  let evidenceSize = 0;
  const topics = new Map<string, (typeof notes)[number]>();
  const sources = new Map<string, Set<string>>();
  for (const note of notes.sort(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.text.localeCompare(b.text),
  )) {
    if (
      !safe(note.text) ||
      !safe(note.key) ||
      containsCredential(note.text) ||
      containsCredential(note.key) ||
      recognizeOwnerCue(note.text, Date.parse(note.updatedAt)) ||
      /^(?:default reply language|reply (?:structure|length|tone)|name|style|이름|호칭|말투)$/iu.test(
        note.key.trim(),
      )
    )
      continue;
    const topic = fingerprint(
      "interest",
      state.reviewAnchor!,
      note.text.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " "),
    );
    if (checked.has(topic)) continue;
    if (note.reference?.lead && !containsCredential(note.reference.lead)) {
      const group = sources.get(topic) ?? new Set<string>();
      group.add(note.reference.lead);
      sources.set(topic, group);
    }
    if (topics.has(topic) || topics.size >= 32 || evidenceSize >= 6000) continue;
    topics.set(topic, note);
    evidenceSize += note.text.length + note.key.length;
    // Batch a backlog into a single synthesis, bounded by evidence size.
  }
  const selected = [...topics.values()];
  const first = selected[0];
  if (!first) return undefined;
  const topicIds = [...topics.keys()];
  const evidence = selected.map(({ key, text, updatedAt, reference }, i) => ({
    alsoSeenIn: [...(sources.get(topicIds[i]) ?? [])]
      .filter((name) => name !== reference?.lead)
      .slice(0, 2),
    key,
    text,
    updatedAt,
    lead: reference?.lead,
    aging: reference?.aging,
  }));
  return {
    id: fingerprint("memory", ...topicIds, JSON.stringify(evidence), String(state.reviewedAt ?? 0)),
    title: first.text,
    reason: "memory" as const,
    date: first.updatedAt,
    topics: evidence,
    topicIds,
  };
}
/** Passive suggestions stay local. A separate opt-in enables a bounded coordinator turn. */
export class ProactiveSuggestions {
  private readonly file: string;
  private cached?: Promise<State>;
  private lane: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(
    private readonly deps: {
      home: string;
      memory: () => Promise<OwnerMemorySnapshot>;
      references?: () => Promise<Hit[]>;
      workspaces: () => Promise<Workspace[]>;
      readFacts?: ReadFacts;
      readTurns?: ReadTurns;
      maintainMemory?: (anchor: string, active: () => boolean) => Promise<void>;
      reviewDaily?: (
        anchor: string,
        turns: DailyTurn[],
        active: () => boolean,
      ) => Promise<DailyOutput | undefined>;
      reviewWeekly?: (
        anchor: string,
        request: WeeklyOffer["request"],
        active: () => boolean,
      ) => Promise<Omit<Decision, "ticket"> | undefined>;
      review?: (request: Initiative) => Promise<void>;
      warn?: () => void;
      now?: () => number;
    },
  ) {
    this.file = join(deps.home, "proactive-suggestions-v1.json");
  }
  private now = () => this.deps.now?.() ?? Date.now();
  private read() {
    this.cached ??= (async () => {
      try {
        const stat = await lstat(this.file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128_000)
          throw Error("Invalid suggestion store");
        // Legacy public suggestions used a fixed catalog. Do not carry them into
        // personal discovery or transfer their opt-in to a different service.
        const raw = JSON.parse(await readFile(this.file, "utf8"));
        for (const field of [
          "publicEnabled",
          "publicTopics",
          "publicFindings",
          "publicNextCheckAt",
        ])
          delete raw[field];
        if (raw.current?.reason === "public-opportunity") raw.current = null;
        return persisted.parse(raw);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return blank();
        throw error;
      }
    })().catch((error) => {
      this.cached = undefined;
      throw error;
    });
    return this.cached;
  }
  private write<T>(fn: (state: State) => Promise<T>, authorize = () => true): Promise<T> {
    const result = this.lane
      .catch(() => {})
      .then(async () => {
        if (!authorize() || this.stopped) throw Error("Suggestion authority unavailable");
        const previous = await this.read();
        const state = structuredClone(previous);
        const value = await fn(state);
        if (!authorize() || this.stopped) throw Error("Suggestion authority unavailable");
        if (JSON.stringify(previous) !== JSON.stringify(state)) {
          await writePrivateFileAtomic(this.file, JSON.stringify(persisted.parse(state)) + "\n");
          this.cached = Promise.resolve(state);
        }
        return value;
      });
    this.lane = result;
    return result;
  }
  start(): void {
    if (this.timer || this.stopped) return;
    const tick = () => void this.check().catch(() => this.deps.warn?.());
    this.timer = setInterval(tick, 30 * 60_000);
    this.timer.unref();
    tick();
  }
  stop(): void {
    this.stopped = true;

    clearInterval(this.timer);
    this.timer = undefined;
  }
  async close(): Promise<void> {
    this.stop();
    await this.lane.catch(() => {});
  }
  async state(authorize: () => boolean, memoryEnabled: boolean) {
    if (!authorize()) throw Error("Suggestion authority unavailable");
    const state = await this.read();
    if (!authorize()) throw Error("Suggestion authority unavailable");
    return {
      enabled: state.enabled,
      publicEnabled: false,
      ...(this.deps.review
        ? { reviewEnabled: !!state.reviewAnchor, reviewedAt: state.reviewedAt }
        : {}),
      revision: state.revision,
      current:
        state.enabled &&
        state.current &&
        (memoryEnabled || state.current.source.kind === "workspace")
          ? structuredClone(state.current)
          : null,
    };
  }
  async toggle(value: boolean, revision: number, authorize: () => boolean) {
    await this.write(async (state) => {
      if (revision !== state.revision) throw Error("Suggestions changed elsewhere");
      if (state.enabled === value) {
        // Even an explicit off on a pristine host must survive default initialization.
        if (!value && state.revision === 0) state.revision++;
        return;
      }
      state.enabled = value;
      state.revision++;
      if (!value) {
        delete state.reviewAnchor;
        delete state.weekly;
        state.cues = [];
        state.current = null;
      }
    }, authorize);
    if (value) await this.tick();
  }
  async configureReview(
    anchor: string,
    enabled: boolean,
    revision: number,
    authorize: () => boolean,
  ) {
    await this.write(async (state) => {
      if (!this.deps.review || state.revision !== revision)
        throw Error("Reload coordinator settings");
      if (enabled) {
        if (!(await this.deps.memory()).enabled) throw Error("Enable memory first");
        state.enabled = true;
        if (state.reviewAnchor !== anchor) state.weekly = newWeek(this.now());
        state.reviewAnchor = anchor;
      } else {
        delete state.reviewAnchor;
        delete state.weekly;
      }
      state.revision++;
    }, authorize);
  }

  async feedback(
    anchor: string,
    agentId: string,
    messageId: string,
    text: string,
    authorize: () => boolean,
  ) {
    if (
      !this.deps.readFacts ||
      !authorize() ||
      (!eligibleExcerpt(text) && !(this.deps.reviewDaily && cleanWorkText(text))) ||
      (await this.read()).reviewAnchor !== anchor
    )
      return;
    await this.write(async (state) => {
      const memory = await this.deps.memory();
      if (!state.enabled || state.reviewAnchor !== anchor || !memory.enabled) return;
      const now = this.now();
      if (!state.weekly || state.weekly.since < (memory.recoveryAfter ?? 0))
        state.weekly = newWeek(now);
      const item = {
        agentId,
        messageId,
        at: now,
        originalDigest: originalDigest({ agentId, messageId, text }),
      };
      if (eligibleExcerpt(text)) recordFeedback(state.weekly, item);
      if (
        this.deps.reviewDaily &&
        cleanWorkText(text) &&
        agentId &&
        agentId.length <= 200 &&
        messageId.length <= 200
      ) {
        const d = (state.weekly.daily ??= { since: state.weekly.since, pending: [], days: [] });
        if (!d.pending.some((r) => r.originalDigest === item.originalDigest))
          d.pending = [...d.pending, item].slice(-16);
      }
    }, authorize);
  }
  async coaching(anchor: string, after = 0) {
    const state = await this.read();
    if (state.reviewAnchor !== anchor || !state.weekly || state.weekly.since < after) return;
    return habits(state.weekly, this.now());
  }

  private reflecting = false;
  private async reflect() {
    if (this.reflecting) return;
    this.reflecting = true;
    try {
      await this.considerDay().catch(() => this.deps.warn?.());
      await this.considerWeek();
    } finally {
      this.reflecting = false;
    }
  }
  private async considerDay() {
    const { readTurns, reviewDaily, references } = this.deps;
    if (this.stopped || !readTurns || !reviewDaily) return;
    const { reviewAnchor: anchor, weekly: w, enabled, revision } = await this.read();
    if (!enabled || !anchor || !w) return;
    const at = this.now(),
      d = w.daily ?? { since: w.since, pending: w.refs, days: [] };
    if (at - d.since < DAY || at < (d.retryAfter ?? 0)) return;
    const valid = async (live: State) => {
      if (
        this.stopped ||
        !live.enabled ||
        live.reviewAnchor !== anchor ||
        live.revision !== revision ||
        live.weekly?.since !== w.since ||
        (live.weekly.daily?.since ?? w.since) !== d.since
      )
        return false;
      const memory = await this.deps.memory();
      return memory.enabled && w.since >= (memory.recoveryAfter ?? 0);
    };
    const reserved = await this.write(async (live) => {
      if (!live.weekly || !(await valid(live)) || (live.weekly.daily?.retryAfter ?? 0) > at)
        return false;
      const day = (live.weekly.daily ??= { ...d, pending: live.weekly.refs });
      day.retryAfter = at + 6 * HOUR;
      return true;
    });
    if (!reserved) return;
    const inputs = async () => reviewInputs(readTurns, (await references?.()) ?? [], d.since, at);
    const { reader, refs } = await inputs();
    const snapshot = {
      ...d,
      pending: [...refs, ...d.pending].sort((a, b) => a.at - b.at).slice(-16),
    };
    const { turns, proofs } = dailyOffer(snapshot, reader);
    const result = turns.length
      ? await reviewDaily(anchor, turns, () => !this.stopped)
      : { notes: [] };
    const notes = result && dailyNotes(result, proofs);
    if (!notes || this.stopped) return;
    const fresh = refs.length ? (await inputs()).reader : reader;
    const committed = await this.write(async (live) => {
      const day = live.weekly?.daily;
      if (
        !day ||
        !(await valid(live)) ||
        JSON.stringify(dailyOffer(snapshot, fresh).proofs) !== JSON.stringify(proofs)
      )
        return;
      if (notes.length) day.days = [...day.days, { at, notes }].slice(-7);
      const consumed = new Set(d.pending.map((r) => r.originalDigest));
      day.pending = day.pending.filter((r) => !consumed.has(r.originalDigest));
      day.since = at;
      delete day.retryAfter;
      return true;
    });
    if (committed && this.deps.maintainMemory && (await this.reviewsFor(anchor))) {
      const current = this.cached;
      await this.deps.maintainMemory(anchor, () => !this.stopped && this.cached === current);
    }
  }
  private async weekReader(w: NonNullable<State["weekly"]>, at: number) {
    const read = this.deps.readTurns;
    if (
      !read ||
      !w.daily?.days.some((day) => day.notes.some((n) => n.sources.some((s) => !s.agentId)))
    )
      return read;
    return reviewInputs(read, (await this.deps.references?.()) ?? [], w.since, at).reader;
  }
  private async considerWeek() {
    const { readFacts, reviewWeekly } = this.deps;
    if (this.stopped || !readFacts || !reviewWeekly) return;
    const state = await this.read();
    const { reviewAnchor: anchor, weekly, revision } = state;
    if (!anchor || !state.enabled || !weekly) return;
    const at = this.now();
    if (at - weekly.since < 7 * DAY || at < (weekly.retryAfter ?? 0)) return;
    const offer = weeklyOffer(weekly, at, readFacts, await this.weekReader(weekly, at));
    if (!offer) return;
    const valid = async (live: State) => {
      if (
        this.stopped ||
        !live.enabled ||
        live.reviewAnchor !== anchor ||
        live.revision !== revision ||
        live.weekly?.since !== weekly.since
      )
        return false;
      const memory = await this.deps.memory();
      return (
        memory.enabled &&
        weekly.since >= (memory.recoveryAfter ?? 0) &&
        readFacts(offer.facts).length === offer.facts.length
      );
    };
    // Persist only a cooldown before generation. Failed runs keep their evidence,
    // even across restarts. Never hold the state write queue during inference.
    const reserved = await this.write(async (live) => {
      if (!live.weekly || (live.weekly.retryAfter ?? 0) > at || !(await valid(live))) return false;
      live.weekly.retryAfter = at + 6 * 60 * 60_000;
      return true;
    });
    if (!reserved) return;
    const decision = await reviewWeekly(anchor, offer.request, () => !this.stopped);
    if (!decision || this.stopped) return;
    const freshReader = await this.weekReader(weekly, at);
    await this.write(async (live) => {
      if (!live.weekly || !(await valid(live))) return;
      const w = live.weekly;
      const fresh = weeklyOffer(weekly, at, readFacts, freshReader);
      if (!fresh || JSON.stringify(fresh.request) !== JSON.stringify(offer.request)) return;
      const next = { ...w, rules: w.rules.filter((r) => !r.trial || at - r.since < 14 * DAY) };
      if (!decideWeek(next, offer, decision, at)) return;
      const consumed = new Set(weekly.refs.map((r) => r.originalDigest));
      next.refs = w.refs.filter((r) => !consumed.has(r.originalDigest));
      next.since = at;
      if (next.daily) next.daily.days = [];
      delete next.retryAfter;
      live.weekly = next;
    });
  }
  private async candidate(state: State, memory: OwnerMemorySnapshot) {
    return reviewCandidate(state, memory, (await this.deps.references?.()) ?? [], this.now());
  }
  // A real scheduler tick is 30 minutes apart. Detect runaway restarts even
  // when each dispatch drains a different set of notes. Never delay deadlines.
  private recentStarts(state: State) {
    const now = this.now();
    return (state.starts ?? []).filter((at) => at <= now && now - at < 60_000);
  }
  private async publish(anchor: string, text: string) {
    // Suppress the whole check-in if the provider echoes a private envelope.
    // A later paragraph may still contain excerpts without a marker of its own.
    if (
      /neko-personal-memory|consolidate_own_memory|Owner-enabled personal check-in|Weekly coordinator retrospective|Weekly coaching review|"(?:ticket|episodePolicy|referencePolicy|coachingPolicy)"\s*:/iu.test(
        text,
      ) ||
      containsCredential(text)
    )
      return "";
    return this.write(async (live) => {
      if (!live.enabled || live.reviewAnchor !== anchor || !(await this.deps.memory()).enabled)
        return "";
      const at = this.now();
      const recent = (live.notices ?? []).filter((row) => at - row.at < TOPIC_DEDUP_WINDOW);
      const seen = new Set(recent.map((row) => row.id));
      const fresh: string[] = [];
      for (const paragraph of text.trim().split(/\n\s*\n/u)) {
        const body = paragraph.trim();
        if (!body || body === "NO_UPDATE") continue;
        const normalized = body
          .normalize("NFKC")
          .toLowerCase()
          .replace(/[*_\x60~]/gu, "")
          .replace(/\s+/gu, " ")
          .replace(/[.!。！]+$/gu, "")
          .trim();
        if (!normalized || normalized === "noupdate") continue;
        const id = fingerprint("notice", anchor, normalized);
        if (seen.has(id)) continue;
        seen.add(id);
        recent.push({ id, at });
        fresh.push(body);
      }
      if (fresh.length) live.notices = recent.slice(-192);
      return fresh.join("\n\n");
    });
  }
  async reviewsFor(anchor: string) {
    const state = await this.read();
    return !this.stopped && state.enabled && state.reviewAnchor === anchor;
  }
  private reviewing = false;
  private async considerReview() {
    const state = await this.read();
    const anchor = state.reviewAnchor;
    if (this.reviewing || !anchor || !this.deps.review || !eligible(state) || this.stopped) return;
    this.reviewing = true;
    try {
      const memory = await this.deps.memory();
      if (!memory.enabled) return;
      const item = await this.candidate(state, memory);
      if (!item || (item.reason === "memory" && this.recentStarts(state).length >= 3)) return;
      const valid = async (live: State) => {
        const latest = await this.deps.memory();
        if (
          this.stopped ||
          live.reviewAnchor !== anchor ||
          live.revision !== state.revision ||
          !latest.enabled ||
          latest.revision !== memory.revision ||
          !eligible(live)
        )
          return false;
        const next = await this.candidate(live, latest);
        return next?.id === item.id && next.title === item.title && next.date === item.date;
      };
      await this.deps.review({
        ...item,
        anchor,
        memory,
        publish: async (text) => this.publish(anchor, text),
        current: async () => valid(await this.read()),
        coaching: await this.coaching(anchor, memory.recoveryAfter),
        reserve: async () => {
          const at = this.now();
          await this.write(async (live) => {
            if (!(await valid(live))) throw Error("Coordinator review changed");
            if (item.reason === "memory") {
              live.starts = [...this.recentStarts(live), at];
              const recent = (live.memoryChecks ?? []).filter(
                (c) => at - c.at < TOPIC_DEDUP_WINDOW,
              );
              live.memoryChecks = [...recent, ...item.topicIds.map((id) => ({ id, at }))].slice(
                -512,
              );
            }
            live.reviewedAt = at;
            if (item.reason === "deadline" || item.reason === "blocked")
              live.reviewed = [...(live.reviewed ?? []), item.id].slice(-96);
          });
        },
      });
    } finally {
      this.reviewing = false;
    }
  }
  // Old clients may still send this RPC. Never launch a second discovery loop.
  async togglePublic(value: boolean, revision: number, authorize: () => boolean) {
    const snapshot = await this.state(authorize, true);
    if (revision !== snapshot.revision) throw Error("Suggestions changed elsewhere");
    if (value) throw Error("Interest discovery is managed in the coordinator briefing");
  }
  async dismiss(id: string, revision: number, authorize: () => boolean) {
    await this.write(async (state) => {
      if (revision !== state.revision || state.current?.id !== id)
        throw Error("Suggestions changed elsewhere");
      this.remember(state.dismissed, id);
      state.current = null;
      state.revision++;
    }, authorize);
  }
  async note(
    text: string,
    source: { agentId: string; messageId?: string },
    authorize: () => boolean,
  ) {
    if (!authorize()) return;
    const initial = await this.read();
    if (!initial.enabled || !authorize() || !(await this.deps.memory()).enabled) return;
    const recognized = recognizeOwnerCue(text, this.now());
    if (!recognized) return;
    let shouldTick = false;
    await this.write(async (state) => {
      if (!state.enabled || !(await this.deps.memory()).enabled) return;
      const key = fingerprint("topic", recognized.topic);
      if (recognized.kind === "closed") {
        this.remember(state.dismissed, key);
        state.cues = state.cues.filter((cue) => cue.id !== key);
        if (state.current?.id === key) {
          state.current = null;
          state.revision++;
        }
        return;
      }
      if (state.dismissed.some(({ id }) => id === key)) return;
      const existing = state.cues.find((item) => item.id === key);
      if (existing?.due === recognized.due && existing.title === recognized.title) return;
      state.cues = [
        ...state.cues.filter((item) => item.id !== key),
        { id: key, title: recognized.title, due: recognized.due, observed: this.now(), ...source },
      ].slice(-CUE_LIMIT);
      shouldTick = true;
    }, authorize);
    if (shouldTick) await this.tick();
  }
  private remember(list: State["dismissed"], id: string): void {
    const index = list.findIndex((row) => row.id === id);
    if (index >= 0) list.splice(index, 1);
    list.push({ id, at: this.now() });
    if (list.length > 96) list.shift();
  }
  async check() {
    await this.tick();
    await Promise.all([this.considerReview(), this.reflect().catch(() => this.deps.warn?.())]);
  }
  async tick(): Promise<void> {
    if (this.stopped || !(await this.read()).enabled) return;
    await this.write(async (state) => {
      if (!state.enabled) return;
      const now = this.now();
      state.dismissed = state.dismissed.filter((entry) => now - entry.at <= 90 * DAY);
      state.offered = state.offered.filter((entry) => now - entry.at <= 90 * DAY);
      if (state.weekly) {
        const memory = await this.deps.memory();
        if (!memory.enabled || state.weekly.since < (memory.recoveryAfter ?? 0))
          delete state.weekly;
      }
      const candidates = await this.candidates(state, now);
      if (state.current) {
        const refreshed =
          candidates.find(({ item }) => item.id === state.current?.id)?.item ?? null;
        if (JSON.stringify(refreshed) !== JSON.stringify(state.current)) {
          state.current = refreshed;
          state.revision++;
        }
      }
      delete state.nextOfferAt;
      const seen = new Set([...state.dismissed, ...state.offered].map(({ id }) => id));
      const best = candidates.filter(({ item }) => !seen.has(item.id)).sort(order)[0];
      const visibleRank = candidates.find(({ item }) => item.id === state.current?.id)?.rank;
      if (
        best &&
        (visibleRank === undefined ||
          best.rank < visibleRank ||
          (state.current && state.reviewed?.includes(state.current.id)))
      ) {
        state.current = best.item;
        this.remember(state.offered, best.item.id);
        state.revision++;
      }
    });
  }
  private async candidates(state: State, now: number): Promise<Ranked[]> {
    const [memory, workspaces] = await Promise.all([this.deps.memory(), this.deps.workspaces()]);
    state.cues = memory.enabled ? state.cues.filter((cue) => cue.due >= now) : [];
    const items = new Map<string, Ranked>();
    const addDeadline = (
      id: string,
      title: string,
      due: number,
      source: ProactiveSuggestion["source"],
    ) => {
      if (!dayInUserRange(due, now)) return;
      items.set(id, {
        rank: Math.max(0, due - now),
        item: { id, title, reason: "deadline", dueDate: dateLabel(due), source },
      });
    };
    for (const cue of state.cues)
      addDeadline(cue.id, cue.title, cue.due, {
        kind: "conversation",
        agentId: cue.agentId,
        ...(cue.messageId ? { messageId: cue.messageId } : {}),
      });
    if (memory.enabled) {
      for (const entry of memory.entries.filter((note) => !isLegacyMemoryTopic(note))) {
        const storedAt = Date.parse(entry.updatedAt);
        if (!Number.isFinite(storedAt) || storedAt > now) continue;
        const cue = recognizeOwnerCue(entry.text, storedAt);
        if (!cue) continue;
        const id = fingerprint("topic", cue.topic);
        if (cue.kind === "closed") {
          items.delete(id);
          continue;
        }
        addDeadline(id, cue.title, cue.due, { kind: "memory", key: entry.key });
      }
    }
    for (const workspace of workspaces) {
      if (
        !workspace.projectId ||
        workspace.archivedAt ||
        workspace.workspacePurpose !== "task" ||
        workspace.taskCompletion?.state !== "blocked" ||
        // Waiting for a file handle to close is a cleanup retry, not a request for the owner.
        waitingForCleanup(workspace.taskCompletion)
      )
        continue;
      const task = workspace.taskCompletion.task;
      const time = Date.parse(task.updatedAt);
      const title = safeLine(workspace.title || workspace.displayName);
      if (!title || !isFreshBlocker(time, now)) continue;
      const id = fingerprint("blocked", workspace.workspaceId, task.id);
      items.set(id, {
        rank: 2 * DAY + (now - time),
        item: {
          id,
          title,
          reason: "blocked",
          source: {
            kind: "workspace",
            workspaceId: workspace.workspaceId,
            projectId: workspace.projectId,
          },
        },
      });
    }

    return [...items.values()].filter(
      ({ item }) => !state.dismissed.some(({ id }) => id === item.id),
    );
  }
}

function isFreshBlocker(time: number, now: number) {
  return Number.isFinite(time) && time <= now && now - time <= blockerFreshness;
}

function waitingForCleanup(completion: NonNullable<Workspace["taskCompletion"]>) {
  return completion.reason === TASK_IN_USE || completion.inventoryPending === true;
}
