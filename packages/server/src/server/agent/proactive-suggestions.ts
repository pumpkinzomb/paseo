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
    nextOfferAt: z.number(),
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
  nextOfferAt: 0,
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
  reason: "deadline" | "blocked" | "memory" | "weekly";
  workspaceId?: string;
  weekly?: WeeklyOffer;
  coaching?: ReturnType<typeof habits>;
  title: string;
  date?: string;
  memory: OwnerMemorySnapshot;
  current: () => Promise<boolean>;
  reserve: (agentId?: string) => Promise<void>;
}
function eligible(state: State, now: number) {
  const hour = new Date(now).getHours();
  return (
    !!state.reviewAnchor &&
    state.enabled &&
    hour >= 8 &&
    hour < 20 &&
    (state.reviewedAt === undefined ||
      (now - state.reviewedAt >= 12 * HOUR &&
        new Date(state.reviewedAt).toDateString() !== new Date(now).toDateString()))
  );
}
function reviewCandidate(state: State, memory: OwnerMemorySnapshot) {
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
  // Dates and ordering can change without new information. Review the set once.
  const entries = memory.entries
    .filter(
      (entry) =>
        safe(entry.text) &&
        !containsCredential(entry.text) &&
        !containsCredential(entry.key) &&
        !recognizeOwnerCue(entry.text, Date.parse(entry.updatedAt)) &&
        !/^(?:default reply language|reply (?:structure|length|tone)|name|style|이름|호칭|말투)$/iu.test(
          entry.key.trim(),
        ),
    )
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const first = entries[0];
  if (first) {
    const id = fingerprint(
      "memory",
      ...Array.from(new Set(entries.map((e) => e.text.normalize("NFKC").trim()))).sort(),
    );
    if (!seen.has(id))
      return { id, title: first.text, reason: "memory" as const, date: first.updatedAt };
  }
  return undefined;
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
      workspaces: () => Promise<Workspace[]>;
      readFacts?: ReadFacts;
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
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 80_000)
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
    this.pendingWeek = undefined;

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

  private pendingWeek?: { agentId: string; anchor: string; at: number; offer: WeeklyOffer };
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
      !eligibleExcerpt(text) ||
      (await this.read()).reviewAnchor !== anchor
    )
      return;
    await this.write(async (state) => {
      const memory = await this.deps.memory();
      if (!state.enabled || state.reviewAnchor !== anchor || !memory.enabled) return;
      const now = this.now();
      if (!state.weekly || state.weekly.since < (memory.recoveryAfter ?? 0))
        state.weekly = newWeek(now);
      recordFeedback(state.weekly, {
        agentId,
        messageId,
        at: now,
        originalDigest: originalDigest({ agentId, messageId, text }),
      });
    }, authorize);
  }
  async coaching(anchor: string, after = 0) {
    const state = await this.read();
    if (state.reviewAnchor !== anchor || !state.weekly || state.weekly.since < after) return;
    return habits(state.weekly, this.now());
  }
  resolveWeek(agentId: string, input: Decision) {
    const pending = this.pendingWeek;
    if (!pending || pending.offer.request.ticket !== input.ticket) return;
    if (pending.agentId !== agentId) throw Error("Different coordinator");
    this.pendingWeek = undefined;
    return this.write(async (state) => {
      const memory = await this.deps.memory();
      const w = state.weekly;
      if (
        !w ||
        state.reviewAnchor !== pending.anchor ||
        pending.at !== w.since ||
        !memory.enabled ||
        pending.at < (memory.recoveryAfter ?? 0) ||
        this.now() - pending.at > 15 * 60000
      )
        return { saved: false };
      const facts = this.deps.readFacts?.(pending.offer.facts);
      if (facts?.length !== pending.offer.facts.length) return { saved: false };
      return { saved: decideWeek(w, pending.offer, input, this.now()) };
    });
  }
  private candidate(state: State, memory: OwnerMemorySnapshot) {
    const ordinary = reviewCandidate(state, memory);
    if (ordinary?.reason === "deadline") return ordinary;
    const w = state.weekly;
    const offer =
      w && w.since >= (memory.recoveryAfter ?? 0) && this.deps.readFacts
        ? weeklyOffer(w, this.now(), this.deps.readFacts)
        : undefined;
    if (offer)
      return {
        reason: "weekly" as const,
        title: "Weekly review",
        weekly: offer,
        id: fingerprint(
          "weekly",
          state.reviewAnchor!,
          String(w!.since),
          ...offer.facts.map((f) => f.originalDigest),
        ),
      };
    return ordinary;
  }
  private reviewing = false;
  private async considerReview() {
    const state = await this.read();
    const anchor = state.reviewAnchor;
    if (
      this.reviewing ||
      !anchor ||
      !this.deps.review ||
      !eligible(state, this.now()) ||
      this.stopped
    )
      return;
    if (this.pendingWeek && this.now() - this.pendingWeek.at > 15 * 60000)
      this.pendingWeek = undefined;
    this.reviewing = true;
    try {
      const memory = await this.deps.memory();
      if (!memory.enabled) return;
      const item = this.candidate(state, memory);
      if (!item) return;
      const valid = async (live: State) => {
        const latest = await this.deps.memory();
        return (
          !this.stopped &&
          live.reviewAnchor === anchor &&
          live.revision === state.revision &&
          latest.enabled &&
          latest.revision === memory.revision &&
          eligible(live, this.now()) &&
          this.candidate(live, latest)?.id === item.id
        );
      };
      await this.deps.review({
        ...item,
        anchor,
        memory,
        current: async () => valid(await this.read()),
        coaching: await this.coaching(anchor, memory.recoveryAfter),
        reserve: async (agentId) => {
          const at = this.now();
          await this.write(async (live) => {
            if (!(await valid(live))) throw Error("Coordinator review changed");
            live.reviewedAt = at;
            if (item.reason === "weekly" && live.weekly) {
              live.weekly.since = at;
              live.weekly.refs = [];
              live.weekly.rules = live.weekly.rules.filter(
                (r) => !r.trial || at - r.since < 14 * DAY,
              );
            }
            live.reviewed = [...(live.reviewed ?? []), item.id].slice(-96);
          });
          if (item.reason === "weekly" && agentId)
            this.pendingWeek = { agentId, anchor, at, offer: item.weekly };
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
    await this.considerReview();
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
      if (state.nextOfferAt > now) return;
      const seen = new Set([...state.dismissed, ...state.offered].map(({ id }) => id));
      const best = candidates.filter(({ item }) => !seen.has(item.id)).sort(order)[0];
      const visibleRank = candidates.find(({ item }) => item.id === state.current?.id)?.rank;
      if (best && (visibleRank === undefined || best.rank + 3 * HOUR < visibleRank)) {
        state.current = best.item;
        this.remember(state.offered, best.item.id);
        state.nextOfferAt = now + DAY;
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
      for (const entry of memory.entries) {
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
