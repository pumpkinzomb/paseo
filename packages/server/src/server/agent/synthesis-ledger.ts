import type { DaemonDatabase, Migration } from "../database/index.js";
import type { Inference } from "./memory-synthesis.js";
export const ledgerMigration: Migration = {
  up(sql) {
    sql.exec(`CREATE TABLE local_memory_inferences(
 record_id TEXT NOT NULL, version INTEGER NOT NULL, evidence TEXT NOT NULL,
 confidence TEXT NOT NULL, observation TEXT NOT NULL,
 PRIMARY KEY(record_id,version));
 CREATE TRIGGER local_memory_forget AFTER UPDATE ON local_memory_records
 WHEN NEW.deleted_at IS NOT NULL OR NEW.source='settings'
 BEGIN DELETE FROM local_memory_inferences WHERE record_id=NEW.id; END;`);
  },
};
export function recordInference(
  db: DaemonDatabase,
  locator: string,
  fingerprint: string,
  text: string,
  inference: Inference,
) {
  db.write((sql) => {
    sql.run(
      `INSERT INTO local_memory_inferences(record_id,version,evidence,confidence,observation)
 SELECT id,version,?,?,? FROM local_memory_records WHERE kind='personal' AND locator=? AND fingerprint=?
 AND user_id=(SELECT user_id FROM local_memory_profile WHERE singleton=1) AND deleted_at IS NULL
 ON CONFLICT(record_id,version) DO UPDATE SET evidence=excluded.evidence,confidence=excluded.confidence`,
      JSON.stringify(inference.evidence),
      inference.confidence,
      text,
      locator,
      fingerprint,
    );
    sql.run(
      `DELETE FROM local_memory_inferences WHERE record_id IN (SELECT id FROM local_memory_records WHERE locator=? AND kind='personal')
 AND version < (SELECT max(version) FROM local_memory_inferences AS history WHERE history.record_id=local_memory_inferences.record_id)-4`,
      locator,
    );
  });
}
export function readInference(
  db: DaemonDatabase,
  locator: string,
  fingerprint: string,
): Inference | undefined {
  const row = db.read((sql) =>
    sql.get<{ confidence: Inference["confidence"]; evidence: string }>(
      `
 SELECT i.confidence,i.evidence FROM local_memory_inferences i JOIN local_memory_records r
 ON i.record_id=r.id AND i.version=r.version
 WHERE r.kind='personal' AND r.locator=? AND r.fingerprint=? AND r.deleted_at IS NULL
 AND r.user_id=(SELECT user_id FROM local_memory_profile WHERE singleton=1)`,
      locator,
      fingerprint,
    ),
  );
  if (row) return { confidence: row.confidence, evidence: JSON.parse(row.evidence) };
}

export const projectInferenceMigration: Migration = {
  up(sql) {
    sql.exec(`CREATE TABLE local_memory_conclusions(
 user_id TEXT NOT NULL, project_id TEXT NOT NULL, agent_id TEXT NOT NULL, created_at INTEGER NOT NULL,
 text TEXT NOT NULL, source_ids TEXT NOT NULL, PRIMARY KEY(user_id,project_id));
 CREATE TRIGGER local_memory_invalidate_conclusion AFTER UPDATE OF fingerprint ON local_memory_records
 WHEN NEW.kind='project' AND NEW.fingerprint IS NOT OLD.fingerprint
 BEGIN DELETE FROM local_memory_conclusions WHERE user_id=NEW.user_id AND project_id=NEW.project_id; END;`);
  },
};
export interface Conclusion {
  text: string;
  sourceIds: string[];
  createdAt: number;
}
export function storeConclusion(
  db: DaemonDatabase,
  project: string,
  agent: string,
  value: Conclusion,
) {
  db.write((sql) =>
    sql.run(
      `INSERT OR REPLACE INTO local_memory_conclusions
 SELECT user_id,?,?,?,?,? FROM local_memory_profile WHERE singleton=1`,
      project,
      agent,
      value.createdAt,
      value.text,
      JSON.stringify(value.sourceIds),
    ),
  );
}
export function getConclusion(
  db: DaemonDatabase,
  project: string,
  agent: string,
): Conclusion | undefined {
  const row = db.read((sql) =>
    sql.get<{ text: string; ids: string; at: number }>(
      `SELECT text,source_ids AS ids,created_at AS at
 FROM local_memory_conclusions WHERE project_id=? AND agent_id=? AND user_id=(SELECT user_id FROM local_memory_profile WHERE singleton=1)`,
      project,
      agent,
    ),
  );
  if (row) return { text: row.text, sourceIds: JSON.parse(row.ids), createdAt: row.at };
}
