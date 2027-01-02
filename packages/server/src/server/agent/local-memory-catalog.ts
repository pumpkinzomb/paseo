import { historicalSubmission } from "./memory-history-origin.js";
import { RECOVERY_PAGE_SIZE, type Receipt } from "./memory-recovery.js";
import type { ReadSql } from "../database/index.js";
import { decisionExcerpt, originalDigest } from "./memory-consolidation.js";
import { containsCredential, credentialLabel } from "./memory-facts.js";
import {
  ledgerMigration,
  recordInference,
  readInference,
  projectInferenceMigration,
  storeConclusion,
  getConclusion,
  type Conclusion,
} from "./synthesis-ledger.js";

import type { Inference } from "./memory-synthesis.js";
import type { Embedder } from "./local-embeddings.js";
import { crossRank, boundedRecall, similarity, type VectorInput } from "./memory-vectors.js";
import { createHash, randomUUID } from "node:crypto";
import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import type { DaemonDatabase, SchemaModule, WriteSql } from "../database/index.js";

export const localMemorySchema: SchemaModule = {
  name: "local_memory",
  migrations: [
    {
      up(sql) {
        sql.exec(`
        CREATE TABLE local_memory_profile (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          user_id TEXT NOT NULL, device_id TEXT NOT NULL
        );
        CREATE TABLE local_memory_records (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device_id TEXT NOT NULL,
          kind TEXT NOT NULL, project_id TEXT NOT NULL, locator TEXT NOT NULL,
          version INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          source TEXT, fingerprint TEXT, deleted_at INTEGER,
          UNIQUE(user_id, kind, project_id, locator)
        );
      `);
        sql.run("INSERT INTO local_memory_profile VALUES (1, ?, ?)", randomUUID(), randomUUID());
      },
    },
    {
      up(sql) {
        sql.exec(
          "ALTER TABLE local_memory_records ADD COLUMN vector BLOB; ALTER TABLE local_memory_records ADD COLUMN model TEXT;",
        );
      },
    },
    ledgerMigration,
    projectInferenceMigration,
    {
      up(sql) {
        sql.exec(
          "CREATE TABLE local_memory_exclusions (agent TEXT NOT NULL, message TEXT NOT NULL, PRIMARY KEY(agent,message)) WITHOUT ROWID",
        );
      },
    },
  ],
};

// Provider admission confirms text fidelity, never the author's identity.
// Keep excluded rows as turn boundaries, without exposing text to memory readers.
const admittedAuthor = `NOT EXISTS (SELECT 1 FROM local_memory_exclusions x
 WHERE x.agent=(SELECT agent_id FROM timeline_scopes WHERE id=timeline_rows.scope_id)
 AND x.message=timeline_rows.client_message_id)`;

interface Profile {
  user_id: string;
  device_id: string;
}
interface Item {
  project: string;
  locator: string;
  source: string;
  updated: number;
  fingerprint: string;
}
interface Row {
  id: string;
  project_id: string;
  locator: string;
  fingerprint: string | null;
}
type Kind = "personal" | "project";
function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Local change metadata and derived vectors. The validated stores remain authoritative, including
// authorization and opt-out. Never use this table as a source of prompt text.
export class LocalMemoryCatalog {
  constructor(
    private readonly db: DaemonDatabase,
    private readonly warn: () => void,
    private readonly model?: Embedder,
    private readonly scope = "",
  ) {}

  excludeNonOwner(agent: string, message: string) {
    this.db.write((sql) => {
      sql.run(
        "INSERT OR IGNORE INTO local_memory_exclusions(agent,message) VALUES(?,?)",
        agent,
        message,
      );
    });
  }

  // Per-notebook receipts, never a global timeline flag. Revalidate live content
  // on every lookup so a rewind, edit or reused message ID cannot replay a note.
  private receipts = new Map<string, Receipt>();
  private receiptBoundary = 0;
  setReceipts(refs: Receipt[], after: number) {
    this.receiptBoundary = after;
    this.receipts = new Map(
      refs.filter((r) => r.at > after).map((r) => [JSON.stringify([r.agentId, r.messageId]), r]),
    );
  }
  private restored(sql: ReadSql, agentId: string, messageId: string | null, seq?: number) {
    if (!messageId || !this.receipts.size) return null;
    const ref = this.receipts.get(JSON.stringify([agentId, messageId]));
    if (!ref) return null;
    const rows = sql.all<{ seq: number; timestamp: string; text: string | null }>(
      `SELECT seq_start seq,json_extract(row,'$.timestamp') timestamp,
    CASE WHEN json_extract(row,'$.item.confirmedPlainUserText') IS NULL AND json_extract(row,'$.item.source') IS NULL
      AND json_extract(row,'$.item.clientMessageId')=client_message_id
      AND json_type(row,'$.item.text')='text' AND length(json_extract(row,'$.item.text')) BETWEEN 2 AND 4096
      THEN json_extract(row,'$.item.text') END text
    FROM timeline_rows WHERE scope_id=(SELECT id FROM timeline_scopes WHERE agent_id=? AND subagent_id IS NULL)
    AND ${admittedAuthor} AND client_message_id=? AND retired_by IS NULL AND item_type='user_message' LIMIT 2`,
      agentId,
      messageId,
    );
    const row = rows[0];
    if (
      rows.length !== 1 ||
      !row?.text ||
      (seq !== undefined && row.seq !== seq) ||
      !(Date.parse(row.timestamp) > this.receiptBoundary)
    )
      return null;
    const text = row.text;
    if (
      credentialLabel(text) ||
      containsCredential(text) ||
      /^(?:\s*[/!])|저장하지|기억하지|잊어|forget|do not (?:store|remember)/iu.test(text)
    )
      return null;
    return originalDigest({ agentId, messageId, text }) === ref.originalDigest ? text : null;
  }
  // Detect inserts and retirements behind a saved cursor without loading message bodies.
  recoveryPrefixCount(agent: string, seq: number) {
    return this.db.read(
      (sql) =>
        sql.get<{ total: number }>(
          `SELECT COUNT(*) AS total FROM timeline_rows INDEXED BY timeline_rows_type
         WHERE scope_id=(SELECT id FROM timeline_scopes WHERE agent_id=? AND subagent_id IS NULL)
         AND retired_by IS NULL AND item_type='user_message' AND seq_start<=?`,
          agent,
          seq,
        )?.total ?? 0,
    );
  }
  repairRange(agent: string) {
    return this.db.read((sql) =>
      sql.get<{ epoch: string; end: number; total: number }>(
        `SELECT s.epoch, max(r.seq_start) AS "end", count(*) AS total FROM timeline_scopes s JOIN timeline_rows r ON r.scope_id=s.id
        WHERE s.agent_id=? AND s.subagent_id IS NULL AND r.item_type='user_message' AND r.retired_by IS NULL GROUP BY s.id`,
        agent,
      ),
    );
  }
  private pairedReply(scope: number, turn: string | null, seq: number, end: number) {
    if (!turn) return null;
    return this.db.read((reader) => {
      const answer = reader.get<{ seq: number; text: string | null }>(
        `SELECT seq_start seq, CASE WHEN json_extract(row,'$.item.source') IS NULL AND json_extract(row,'$.item.voiceCallId') IS NULL
        AND length(json_extract(row,'$.item.text'))<=4096 THEN json_extract(row,'$.item.text') END text
        FROM timeline_rows INDEXED BY timeline_rows_turn WHERE scope_id=? AND retired_by IS NULL AND turn_id=?
        AND seq_start>? AND seq_start<? AND item_type='assistant_message' ORDER BY seq_start DESC LIMIT 1`,
        scope,
        turn,
        seq,
        end,
      );
      return answer ? replyText(reader, scope, answer.seq, answer.text) : null;
    });
  }
  // Called only for already matched episodes. Revalidate the same source,
  // and stop at the next user row even if the provider reused a turn ID.
  episodeReply(ref: Receipt) {
    if (!this.admittedExcerpts([ref]).length) return;
    const row = this.db.read((sql) =>
      sql.get<{ scope: number; seq: number; turn: string | null; end: number | null }>(
        `
      SELECT r.scope_id scope,r.seq_start seq,r.turn_id turn,
        (SELECT min(n.seq_start) FROM timeline_rows n INDEXED BY timeline_rows_type
          WHERE n.scope_id=r.scope_id AND n.retired_by IS NULL AND n.item_type='user_message'
          AND n.seq_start>r.seq_start) AS "end"
      FROM timeline_rows r JOIN timeline_scopes s ON r.scope_id=s.id
      WHERE s.agent_id=? AND s.subagent_id IS NULL AND r.client_message_id=?
        AND r.retired_by IS NULL AND r.item_type='user_message'`,
        ref.agentId,
        ref.messageId,
      ),
    );
    if (row)
      return this.pairedReply(row.scope, row.turn, row.seq, row.end ?? Number.MAX_SAFE_INTEGER);
  }
  recoveryPage(
    agent: string,
    cursor?: { epoch: string; seq: number },
    withReplies = false,
    repair = false,
  ) {
    return this.db.read((sql) => {
      const scope = sql.get<{ id: number; epoch: string }>(
        "SELECT id,epoch FROM timeline_scopes WHERE agent_id=? AND subagent_id IS NULL",
        agent,
      );
      if (!scope) return;
      const seq = cursor?.epoch === scope.epoch ? cursor.seq : -1;
      const rows = sql.all<{
        seq: number;
        turn: string | null;
        timestamp: string;
        id: string | null;
        text: string | null;
      }>(
        `SELECT seq_start seq,turn_id turn,json_extract(row,'$.timestamp') timestamp,CASE WHEN ${admittedAuthor} THEN client_message_id END id,
        CASE WHEN ${admittedAuthor} AND json_extract(row,'$.item.confirmedPlainUserText')=1
        AND json_extract(row,'$.item.source') IS NULL
        AND length(json_extract(row,'$.item.text')) BETWEEN ${withReplies ? 1 : 2} AND 4096
        THEN json_extract(row,'$.item.text') END text
        FROM timeline_rows INDEXED BY timeline_rows_type WHERE scope_id=? AND retired_by IS NULL
        AND item_type='user_message' AND seq_start>? ORDER BY seq_start LIMIT ${RECOVERY_PAGE_SIZE + Number(withReplies)}`,
        scope.id,
        seq,
      );
      return {
        epoch: scope.epoch,
        seq: rows.at(-1)?.seq ?? seq,
        rows: rows.slice(0, RECOVERY_PAGE_SIZE).map((r, i) => ({
          seq: r.seq,
          reply: withReplies
            ? () =>
                this.pairedReply(
                  scope.id,
                  r.turn,
                  r.seq,
                  rows[i + 1]?.seq ?? Number.MAX_SAFE_INTEGER,
                )
            : undefined,
          agent,
          id: r.id ?? "",
          text:
            r.text ??
            this.restored(sql, agent, r.id, r.seq) ??
            ((withReplies || repair) &&
            r.id &&
            Date.parse(r.timestamp) > this.receiptBoundary &&
            !this.receipts.has(JSON.stringify([agent, r.id]))
              ? historicalSubmission(sql, scope.id, r.seq, r.id)
              : undefined) ??
            "",
          kind: "user_message",
          at: Date.parse(r.timestamp),
        })),
      };
    });
  }
  async historyRows(ids: string[], after: number, includeReplies: boolean) {
    const out: import("./memory-insights.js").HistoryRow[] = [];
    let budget = 3000;
    for (const agent of ids.slice(-8).toReversed()) {
      const scope = this.db.read((sql) =>
        sql.get<{ id: number }>(
          "SELECT id FROM timeline_scopes WHERE agent_id=? AND subagent_id IS NULL",
          agent,
        ),
      );
      if (!scope) continue;
      const events: ReviewEvent[] = [];
      const types = includeReplies ? ["user_message", "assistant_message"] : ["user_message"];
      for (const kind of types) {
        let before = Number.MAX_SAFE_INTEGER;
        let left = kind === "user_message" && includeReplies ? Math.ceil(budget / 2) : budget;
        while (left > 0) {
          const limit = Math.min(left, 64);
          const rows = this.reviewPage(agent, scope.id, kind, before, limit);
          budget -= rows.length;
          left -= rows.length;
          events.push(...rows);
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (rows.length < limit) break;
          before = rows[rows.length - 1].seq;
        }
      }
      for (const row of events.sort((a, b) => b.seq - a.seq)) {
        const at = Date.parse(row.timestamp);
        if (at > after)
          out.push({
            kind: row.kind,
            turnId: row.turnId,
            at,
            agent,
            id: row.id ?? "",
            text: row.id || row.kind === "assistant_message" ? (row.text ?? "") : "",
          });
      }
      if (!budget) break;
    }
    return out.toReversed();
  }
  private reviewPage(agent: string, scope: number, kind: string, before: number, limit: number) {
    return this.db.read((sql) =>
      sql
        .all<ReviewEvent>(
          `SELECT seq_start seq,turn_id turnId,item_type AS kind,json_extract(row,'$.timestamp') AS timestamp,
       coalesce(client_message_id,json_extract(row,'$.item.clientMessageId')) AS id,
       CASE WHEN item_type='assistant_message' AND json_extract(row,'$.item.source') IS NULL AND json_extract(row,'$.item.voiceCallId') IS NULL AND length(json_extract(row,'$.item.text'))<=4096 THEN json_extract(row,'$.item.text')
       WHEN item_type='assistant_message' THEN NULL
       WHEN ${admittedAuthor} AND json_extract(row,'$.item.confirmedPlainUserText')=1 AND json_extract(row,'$.item.source') IS NULL
       AND length(json_extract(row,'$.item.text')) BETWEEN 2 AND 240 THEN json_extract(row,'$.item.text') END AS text
       FROM timeline_rows INDEXED BY timeline_rows_type WHERE scope_id=? AND retired_by IS NULL
       AND item_type=? AND seq_start<? ORDER BY seq_start DESC LIMIT ?`,
          scope,
          kind,
          before,
          limit,
        )
        .map((row) => {
          if (kind === "assistant_message") row.text = replyText(sql, scope, row.seq, row.text);
          if (kind !== "user_message" || row.text !== null) return row;
          const text = this.restored(sql, agent, row.id, row.seq);
          if (text && text.length <= 240) row.text = text;
          return row;
        }),
    );
  }
  // A checkpoint view over live rows, not another copy of private history.
  // Separate indexed seeks keep tool-heavy conversations cheap.
  workWindow(agentId: string) {
    return this.db.read((sql) => {
      const scope = sql.all<{ id: number }>(
        "SELECT id FROM timeline_scopes WHERE agent_id=? AND subagent_id IS NULL",
        agentId,
      )[0];
      if (!scope) return [];
      const read = (kind: string, limit: number) =>
        sql.all<{
          seq: number;
          turnId: string | null;
          at: string;
          kind: string;
          text: string | null;
          id: string | null;
        }>(
          `SELECT seq_start seq,turn_id turnId,client_message_id id,item_type kind,json_extract(row,'$.timestamp') at,
        CASE WHEN json_extract(row,'$.item.source') IS NULL AND
          ${admittedAuthor} AND json_extract(row,'$.item.confirmedPlainUserText')=1
          AND length(json_extract(row,'$.item.text'))<=4096 THEN json_extract(row,'$.item.text') END text
        FROM timeline_rows INDEXED BY timeline_rows_type WHERE scope_id=? AND retired_by IS NULL AND item_type=?
        AND (item_type!='compaction' OR (json_extract(row,'$.item.status')='completed'
        AND coalesce(json_extract(row,'$.item.outcome'),'succeeded')='succeeded'
        AND coalesce(json_extract(row,'$.item.completionEvidence'),'')!='turn-ended'))
        ORDER BY seq_start DESC LIMIT ?`,
          scope.id,
          kind,
          limit,
        );
      const rows = [...read("user_message", 64), ...read("compaction", 1)].sort(
        (a, b) => b.seq - a.seq,
      );
      let before = Number.MAX_SAFE_INTEGER;
      return rows.map((row) => {
        const end = before;
        if (row.kind === "user_message") {
          before = row.seq;
          row.text ??= this.restored(sql, agentId, row.id, row.seq);
        }
        // A lazy seek avoids reading any reply for unrelated turns.
        const reply = () => {
          if (!row.turnId || !row.text || row.kind !== "user_message") return null;
          return this.pairedReply(scope.id, row.turnId, row.seq, end);
        };
        return Object.assign(row, { reply });
      });
    });
  }
  // Owner-only, on demand. Read a bounded projection from the live timeline.
  // No history copy, network call or model turn. Never infer a provider summary.
  conversationHistory(ids: string[], after = 0) {
    const episodes: NonNullable<OwnerMemorySnapshot["context"]>["episodes"] = [];
    const compactions: NonNullable<OwnerMemorySnapshot["context"]>["compactions"] = [];
    for (const id of ids.slice(-8).toReversed()) {
      const rows = this.db.read((sql) =>
        sql
          .all<{
            kind: string;
            id: string | null;
            seq: number;
            at: string;
            text: string | null;
            trigger: string | null;
            pre: number | null;
            summary: string | null;
          }>(
            `SELECT seq_start seq,turn_id turnId,client_message_id id,item_type kind, json_extract(row,'$.timestamp') at,
        CASE WHEN item_type='user_message' AND ${admittedAuthor} AND json_extract(row,'$.item.confirmedPlainUserText')=1
          AND json_extract(row,'$.item.source') IS NULL THEN substr(json_extract(row,'$.item.text'),1,239) END text,
        json_extract(row,'$.item.trigger') AS "trigger", json_extract(row,'$.item.preTokens') pre,
        substr(json_extract(row,'$.item.summary'),1,3000) summary
        FROM timeline_rows WHERE scope_id=(SELECT id FROM timeline_scopes WHERE agent_id=? AND subagent_id IS NULL)
        AND retired_by IS NULL AND (item_type='user_message' OR (item_type='compaction'
        AND json_extract(row,'$.item.status')='completed' AND coalesce(json_extract(row,'$.item.outcome'),'succeeded')='succeeded'
        AND coalesce(json_extract(row,'$.item.completionEvidence'),'')!='turn-ended'))
        ORDER BY seq_start DESC LIMIT 120`,
            id,
          )
          .map((row) => {
            if (row.kind === "user_message" && !row.text)
              row.text = this.restored(sql, id, row.id, row.seq)?.slice(0, 239) ?? null;
            return row;
          }),
      );
      let boundary: (typeof compactions)[number] | undefined;
      for (const row of rows) {
        if (!(Date.parse(row.at) > after)) continue;
        if (row.kind === "compaction") {
          if (compactions.length >= 5) {
            boundary = undefined;
            continue;
          }
          boundary = {
            at: row.at,
            requests: [],
            ...(row.trigger ? { trigger: row.trigger } : {}),
            ...(typeof row.pre === "number" ? { preTokens: row.pre } : {}),
            ...(row.summary && !containsCredential(row.summary) ? { summary: row.summary } : {}),
          };
          compactions.push(boundary);
        } else if (
          typeof row.text === "string" &&
          row.text.trim().length >= 8 &&
          !credentialLabel(row.text) &&
          !containsCredential(row.text) &&
          !/^(?:\s*[/<]|기억해)|password|비번|계좌|주민번호|token|토큰|비밀|credential|secret|private.key|api.?key|sk-|ghp_|https?:|@/iu.test(
            row.text,
          )
        ) {
          appendEpisode(episodes, row.at, row.text);
          if (boundary && boundary.requests.length < 3) boundary.requests.push(row.text);
        }
      }
      if (compactions.length >= 5 && episodes.length >= 6) break;
    }
    return { episodes, compactions };
  }
  // Rehydrate only owner-admitted references, never arbitrary history.
  admittedExcerpts(
    refs: Array<Inference["evidence"][number] & { originalDigest?: string }>,
    repair = false,
  ) {
    return this.db.read((sql) =>
      refs
        .slice(-16)
        .flatMap(({ agentId, messageId, at, originalDigest: proof }) => {
          // Indexed lookup, including older evidence outside the recent timeline page.
          const rows = sql.all<{
            id: string;
            text: string;
            confirmed: number | null;
            scope: number;
            seq: number;
            timestamp: string;
            source: string | null;
          }>(
            `SELECT scope_id scope,seq_start seq,json_extract(row,'$.timestamp') timestamp,json_extract(row,'$.item.clientMessageId') id,json_extract(row,'$.item.text') text,
          json_extract(row,'$.item.confirmedPlainUserText') confirmed,json_extract(row,'$.item.source') source
         FROM timeline_rows WHERE scope_id=(SELECT id FROM timeline_scopes WHERE agent_id=? AND subagent_id IS NULL)
          AND ${admittedAuthor} AND client_message_id=? AND retired_by IS NULL AND item_type='user_message' LIMIT 2`,
            agentId,
            messageId,
          );
          const row = rows[0];
          if (
            rows.length !== 1 ||
            !row ||
            row.source !== null ||
            row.id !== messageId ||
            typeof row.text !== "string"
          )
            return [];
          // Capture and timeline persistence use different clocks. Identity
          // comes from the unique scoped message and its admitted projection.
          // Neither clock can move a message across a forget boundary.
          if (
            repair &&
            (!(at > this.receiptBoundary) || !(Date.parse(row.timestamp) > this.receiptBoundary))
          )
            return [];
          const item = { agentId, messageId, at, text: row.text };
          if (proof && originalDigest(item) !== proof) {
            const excerpt = decisionExcerpt(item.text);
            if (!excerpt || originalDigest({ ...item, text: excerpt }) !== proof) return [];
            return [{ ...item, text: excerpt }];
          }
          if (!proof && row.confirmed !== 1 && !this.restored(sql, agentId, messageId)) {
            if (
              !repair ||
              this.receipts.has(JSON.stringify([agentId, messageId])) ||
              historicalSubmission(sql, row.scope, row.seq, messageId) !== row.text
            )
              return [];
          }
          return [item];
        })
        .sort((a, b) => a.at - b.at),
    );
  }
  synthesisModel() {
    return this.model;
  }
  forConversation(scope: string) {
    return new LocalMemoryCatalog(this.db, this.warn, this.model, scope);
  }
  private locator(key: string) {
    return digest(this.scope ? [this.scope, key.toLowerCase()] : key.toLowerCase());
  }

  inference(entry: OwnerMemorySnapshot["entries"][number]) {
    try {
      return readInference(this.db, this.locator(entry.key), digest(entry));
    } catch {
      this.warn();
      return undefined;
    }
  }
  rememberInference(entry: OwnerMemorySnapshot["entries"][number], inference: Inference) {
    try {
      recordInference(this.db, this.locator(entry.key), digest(entry), entry.text, inference);
    } catch {
      this.warn();
    }
  }
  saveConclusion(project: string, agent: string, value: Conclusion) {
    try {
      storeConclusion(this.db, project, agent, value);
    } catch {
      this.warn();
    }
  }
  conclusion(project: string, agent: string) {
    try {
      return getConclusion(this.db, project, agent);
    } catch {
      this.warn();
      return undefined;
    }
  }
  previousInference(entry: OwnerMemorySnapshot["entries"][number]) {
    if (!this.inference(entry)) return;
    return this.db.read(
      (sql) =>
        sql.get<{ observation: string }>(
          `
      SELECT i.observation FROM local_memory_inferences i JOIN local_memory_records r
      ON i.record_id=r.id AND i.version<r.version
      WHERE r.kind='personal' AND r.locator=? AND r.fingerprint=? AND r.deleted_at IS NULL
      AND r.user_id=(SELECT user_id FROM local_memory_profile WHERE singleton=1)
      ORDER BY i.version DESC LIMIT 1`,
          this.locator(entry.key),
          digest(entry),
        )?.observation,
    );
  }
  close() {
    this.model?.close?.();
  }
  conversationScopes() {
    return this.db.read(
      (sql) =>
        new Set(
          sql
            .all<{ project_id: string }>(
              "SELECT DISTINCT project_id FROM local_memory_records WHERE kind='personal' AND project_id<>'' AND deleted_at IS NULL AND user_id=(SELECT user_id FROM local_memory_profile WHERE singleton=1)",
            )
            .map((row) => row.project_id),
        ),
    );
  }
  recallLinked(
    query: string,
    notes: { scope: string; entry: OwnerMemorySnapshot["entries"][number] }[],
  ) {
    if (!notes.length) return;
    return this.recall(
      null,
      query,
      notes.map(({ scope, entry }) => ({
        personalScope: scope,
        locator: scope ? digest([scope, entry.key.toLowerCase()]) : this.locator(entry.key),
        text: entry.text,
        title: entry.key,
        updated: Date.parse(entry.updatedAt),
        expectedFingerprint: digest(entry),
      })),
    );
  }

  recallPersonal(query: string, snapshot: OwnerMemorySnapshot) {
    return this.recall(null, query, this.personalInputs(snapshot));
  }

  async notebookVectors(snapshot: OwnerMemorySnapshot) {
    if (!this.model) return;
    const result = await similarity(
      this.db,
      this.model,
      null,
      null,
      this.personalInputs(snapshot),
      this.scope,
    );
    return result?.vectors;
  }
  private personalInputs(snapshot: OwnerMemorySnapshot) {
    return snapshot.entries.map((entry) => ({
      locator: this.locator(entry.key),
      text: entry.text,
      expectedFingerprint: digest(entry),
      title: entry.key,
      updated: Date.parse(entry.updatedAt),
    }));
  }
  async recall(project: string | null, query: string, items: VectorInput[]) {
    if (!this.model) return;
    // Starting the local model is slower than scoring a warm query. Read its state
    // before similarity starts the worker. Never extend the reranking budget.
    const budget = project === null ? 350 : 3000;
    const limit = project === null && this.model.cold ? 1500 : budget;
    const start = performance.now();
    const work = similarity(this.db, this.model, project, query, items, this.scope).catch(() => {
      this.warn();
      return undefined;
    });
    const base = await boundedRecall(work, limit);
    const remaining = Math.min(1000, budget - (performance.now() - start));
    if (!base || remaining < 50 || !this.model.rerank || items.length < 4) return base;
    const refined = crossRank(this.model, items, query, base).catch(() => base);
    return (await boundedRecall(refined, remaining)) ?? base;
  }

  personalChange(key: string, entry?: OwnerMemorySnapshot["entries"][number]) {
    const locator = this.locator(key);
    return this.sync(
      "personal",
      entry
        ? [
            {
              project: this.scope,
              locator,
              source: entry.source.kind,
              updated: Date.parse(entry.updatedAt),
              fingerprint: digest(entry),
            },
          ]
        : [],
      locator,
    );
  }

  notebookHealth(snapshot: OwnerMemorySnapshot) {
    const rows = this.db.read((sql) =>
      sql.all<{ locator: string; fingerprint: string | null; missing: number }>(
        `SELECT locator,fingerprint,vector IS NULL AS missing FROM local_memory_records
         WHERE user_id=(SELECT user_id FROM local_memory_profile WHERE singleton=1)
         AND kind='personal' AND project_id=? AND deleted_at IS NULL`,
        this.scope,
      ),
    );
    const fingerprints = new Map(rows.map((r) => [r.locator, r.fingerprint]));
    return {
      stale:
        rows.length !== snapshot.entries.length ||
        snapshot.entries.some((e) => fingerprints.get(this.locator(e.key)) !== digest(e)),
      missingVectors: !!this.model && rows.some((r) => r.missing),
    };
  }
  personal(snapshot: OwnerMemorySnapshot) {
    return this.sync(
      "personal",
      snapshot.entries.map((entry) => ({
        project: this.scope,
        locator: this.locator(entry.key),
        source: entry.source.kind,
        updated: Date.parse(entry.updatedAt),
        fingerprint: digest(entry),
      })),
    );
  }

  projects(entries: { project: string; id: string; approvedAt: number }[]) {
    return this.sync(
      "project",
      entries.map((entry) => ({
        project: entry.project,
        locator: entry.id,
        source: "retrospective",
        updated: entry.approvedAt,
        fingerprint: digest(entry),
      })),
    );
  }

  private sync(kind: Kind, entries: Item[], locator?: string) {
    try {
      this.db.write((sql) => {
        const profile = sql.get<Profile>("SELECT * FROM local_memory_profile WHERE singleton=1");
        if (!profile) throw new Error("Missing local memory profile");
        reconcile(sql, profile, kind, entries, this.scope, locator);
      });
      return true;
    } catch {
      this.warn();
      return false;
    }
  }
}

function reconcile(
  sql: WriteSql,
  profile: Profile,
  kind: Kind,
  entries: Item[],
  scope: string,
  locator?: string,
) {
  const rows = locator
    ? sql.all<Row>(
        "SELECT id, project_id, locator, fingerprint FROM local_memory_records WHERE user_id=? AND kind=? AND project_id=? AND locator=?",
        profile.user_id,
        kind,
        scope,
        locator,
      )
    : sql.all<Row>(
        "SELECT id, project_id, locator, CASE WHEN deleted_at IS NULL THEN fingerprint END AS fingerprint FROM local_memory_records WHERE user_id=? AND kind=? AND (kind!='personal' OR project_id=?)",
        profile.user_id,
        kind,
        scope,
      );
  const byKey = new Map(rows.map((row) => [JSON.stringify([row.project_id, row.locator]), row]));
  for (const item of entries) {
    const key = JSON.stringify([item.project, item.locator]);
    const old = byKey.get(key);
    byKey.delete(key);
    if (old?.fingerprint === item.fingerprint) continue;
    sql.run(
      `INSERT INTO local_memory_records
      (id,user_id,device_id,kind,project_id,locator,version,updated_at,source,fingerprint)
      VALUES (?,?,?,?,?,?,1,?,?,?)
      ON CONFLICT(id) DO UPDATE SET version=version+1, device_id=excluded.device_id,
      updated_at=excluded.updated_at, source=excluded.source, fingerprint=excluded.fingerprint,
      deleted_at=NULL, vector=NULL, model=NULL`,
      old?.id ?? randomUUID(),
      profile.user_id,
      profile.device_id,
      kind,
      item.project,
      item.locator,
      item.updated,
      item.source,
      item.fingerprint,
    );
  }
  const now = Date.now();
  for (const row of byKey.values()) {
    if (row.fingerprint === null) continue;
    sql.run(
      `UPDATE local_memory_records SET version=version+1, updated_at=?, deleted_at=?,
      fingerprint=NULL, source=NULL, vector=NULL, model=NULL WHERE id=?`,
      now,
      now,
      row.id,
    );
  }
}

function appendEpisode(
  episodes: NonNullable<OwnerMemorySnapshot["context"]>["episodes"],
  timestamp: string,
  text: string,
) {
  const at = Date.parse(timestamp);
  if (!Number.isFinite(at)) return;
  const last = episodes.at(-1);
  if (!last || Date.parse(last.at) - at >= 30 * 60_000) {
    if (episodes.length < 6) episodes.push({ at: timestamp, requests: [text] });
  } else if (last.requests.length < 3 && !last.requests.includes(text)) last.requests.push(text);
}

// Streaming rows deliberately store an empty body. Admit only complete replies,
// never a prefix that could split a credential or a truncation marker.
function replyText(sql: ReadSql, scope: number, seq: number, inline: string | null) {
  if (inline !== "") return inline;
  let text = "";
  try {
    for (const part of sql.iterate<{ seq: number; body: string | null }>(
      "SELECT seq, CASE WHEN length(text_json)<=24578 THEN text_json END body FROM timeline_text WHERE scope_id=? AND seq_start=? ORDER BY seq LIMIT 4097",
      scope,
      seq,
    )) {
      if (!part.body || part.seq === Number.MAX_SAFE_INTEGER) return null;
      const value: unknown = JSON.parse(part.body);
      if (typeof value !== "string" || !value || text.length + value.length > 4096) return null;
      text += value;
    }
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
  return text || null;
}
interface ReviewEvent {
  turnId: string | null;
  seq: number;
  kind: string;
  timestamp: string;
  id: string | null;
  text: string | null;
}
