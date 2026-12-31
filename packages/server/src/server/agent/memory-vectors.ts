import { rankMemory } from "./memory-recall.js";
import type { DaemonDatabase } from "../database/index.js";
import { MODEL_ID, type Embedder } from "./local-embeddings.js";

interface VectorRow {
  id: string;
  version: number;
  fingerprint: string;
  vector: Uint8Array | null;
  model: string | null;
}
export interface VectorInput {
  personalScope?: string;
  locator: string;
  expectedFingerprint?: string;
  title?: string;
  evidence?: string[];
  updated?: number;
  text: string;
}
export interface Similarities {
  scores: number[];
  cross?: Map<number, number>;
  vectors: Float32Array[];
}
export function cosine(a: Float32Array, b: Float32Array) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return Math.min(1, Math.max(-1, sum));
}
function valid(v: Float32Array) {
  return v.length === 384 && Math.abs(Math.hypot(...v) - 1) < 0.01;
}
function cached(row: VectorRow) {
  if (row.model !== MODEL_ID || row.vector?.byteLength !== 384 * 4) return null;
  const vector = new Float32Array(Uint8Array.from(row.vector).buffer);
  return valid(vector) ? vector : null;
}

export async function similarity(
  db: DaemonDatabase,
  model: Embedder,
  project: string | null,
  query: string,
  inputs: VectorInput[],
  personalScope = "",
): Promise<Similarities | undefined> {
  if (!inputs.length || !query.trim()) return;
  const rows = db.read((sql) =>
    inputs.map((item) =>
      sql.get<VectorRow>(
        `SELECT id,version,vector,model,fingerprint FROM local_memory_records
 WHERE user_id=(SELECT user_id FROM local_memory_profile WHERE singleton=1)
 AND kind=? AND project_id=? AND locator=? AND deleted_at IS NULL`,
        project === null ? "personal" : "project",
        project ?? item.personalScope ?? personalScope,
        item.locator,
      ),
    ),
  );
  const misses: number[] = [];
  const vectors: Float32Array[] = [];
  for (const [i, row] of rows.entries()) {
    if (
      !row ||
      (inputs[i].expectedFingerprint && inputs[i].expectedFingerprint !== row.fingerprint)
    )
      return;
    const vector = cached(row);
    if (vector) vectors[i] = vector;
    else misses.push(i);
  }
  let queryVector: Float32Array;
  let offset = 0;
  do {
    const batch = misses.slice(offset, offset + 32);
    offset += batch.length;
    const output = await model.embed([query.slice(0, 512), ...batch.map((i) => inputs[i].text)]);
    if (!output || output.length !== batch.length + 1 || !output.every(valid)) return;
    queryVector = output[0];
    if (batch.length)
      db.write((sql) => {
        for (const [position, i] of batch.entries()) {
          const row = rows[i]!;
          vectors[i] = output[position + 1];
          // A concurrent edit, deletion or re-addition supersedes this in-flight result.
          sql.run(
            "UPDATE local_memory_records SET vector=?,model=? WHERE id=? AND version=? AND deleted_at IS NULL",
            new Uint8Array(vectors[i].buffer, vectors[i].byteOffset, vectors[i].byteLength),
            MODEL_ID,
            row.id,
            row.version,
          );
        }
      });
  } while (offset < misses.length);
  return { scores: vectors.map((v) => cosine(queryVector, v)), vectors };
}

export async function boundedRecall<T>(work: Promise<T>, limit: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), limit);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The second pass can only promote candidates from the already authorized shortlist.
export async function crossRank(
  model: Embedder,
  inputs: VectorInput[],
  query: string,
  base: Similarities,
) {
  if (!model.rerank || inputs.length < 4) return base;
  const candidates = rankMemory(
    query,
    inputs,
    (item) => ({
      text: item.text,
      title: item.title,
      updated: item.updated ?? 0,
      evidence: item.evidence,
    }),
    base,
  )
    .filter((hit) => hit.score > 0)
    .slice(0, 8);
  if (candidates.length < 4) return base;
  const result = await model.rerank(
    query.slice(0, 512),
    candidates.map(({ item }) => (item.title ? item.title + " " + item.text : item.text)),
  );
  if (!result || result.length !== candidates.length || !result.every(Number.isFinite)) return base;
  const cross = new Map<number, number>();
  for (const [i, hit] of candidates.entries()) cross.set(inputs.indexOf(hit.item), result[i]);
  return { ...base, cross };
}
