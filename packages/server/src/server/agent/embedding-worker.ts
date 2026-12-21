import { readFile } from "node:fs/promises";
import { parentPort } from "node:worker_threads";
import { Tokenizer } from "@huggingface/tokenizers";
import { env, InferenceSession, Tensor } from "onnxruntime-web";

const asset = (name: string) => readFile(new URL(name, import.meta.url));
// Both pinned models share vocabulary, normalization, segmentation and special tokens.
// Pair windows are bounded explicitly below, so padding and truncation settings are unused.
async function loadCrossEncoder(tokenizer: Tokenizer) {
  const session = await InferenceSession.create(await asset("cross/model_qint8_arm64.onnx"), {
    executionProviders: ["wasm"],
  });
  return async (query: string, passage: string) => {
    // XLM-R pairs have two separators. Reserve space for both sides.
    const q = tokenizer.encode(query, { add_special_tokens: false }).ids.slice(0, 80);
    const p = tokenizer.encode(passage, { add_special_tokens: false }).ids.slice(0, 188);
    const ids = [0, ...q, 2, 2, ...p, 2];
    const shape = [1, ids.length];
    const result = await session.run({
      input_ids: new Tensor("int64", BigInt64Array.from(ids, BigInt), shape),
      attention_mask: new Tensor("int64", new BigInt64Array(ids.length).fill(1n), shape),
    });
    const logit = Number(result.logits.data[0]);
    result.logits.dispose();
    if (!Number.isFinite(logit)) throw Error("Invalid reranker score");
    return logit;
  };
}
async function start() {
  env.wasm.numThreads = 1;
  const tokenizer = new Tokenizer(
    JSON.parse((await asset("tokenizer.json")).toString()),
    JSON.parse((await asset("tokenizer_config.json")).toString()),
  );
  const session = await InferenceSession.create(await asset("model_quantized.onnx"), {
    executionProviders: ["wasm"],
  });
  async function embed(text: string) {
    const tokens = tokenizer.encode(text).ids;
    const pooled = new Float32Array(384);
    // Preserve both boundary tokens for each 128-token sentence-transformer window.
    const body = tokens.slice(1, -1);
    for (let offset = 0; offset < Math.max(1, body.length); offset += 126) {
      const ids = [tokens[0], ...body.slice(offset, offset + 126), tokens[tokens.length - 1]];
      const tensor = (values: number[]) =>
        new Tensor("int64", BigInt64Array.from(values, BigInt), [1, ids.length]);
      const result = await session.run({
        input_ids: tensor(ids),
        attention_mask: tensor(ids.map(() => 1)),
        token_type_ids: tensor(ids.map(() => 0)),
      });
      const data = result.last_hidden_state.data as Float32Array;
      if (data.length !== ids.length * pooled.length) throw Error("Invalid embedding dimensions");
      for (let i = 0; i < data.length; i++) pooled[i % pooled.length] += data[i];
      result.last_hidden_state.dispose();
    }
    const norm = Math.hypot(...pooled);
    if (!Number.isFinite(norm) || !norm) throw Error("Invalid embedding");
    return pooled.map((x) => x / norm);
  }
  let cross: Awaited<ReturnType<typeof loadCrossEncoder>> | undefined;
  let disableCross = false;
  parentPort?.on("message", async (request: string[] | { query: string; passages: string[] }) => {
    if (!Array.isArray(request)) {
      const scores = new Float32Array(request.passages.length);
      try {
        if (disableCross) throw Error("Cross-encoder unavailable");
        cross ??= await loadCrossEncoder(tokenizer);
        for (const [i, passage] of request.passages.entries())
          scores[i] = await cross(request.query, passage);
        parentPort?.postMessage([scores], []);
      } catch {
        disableCross = true;
        parentPort?.postMessage([], []);
      }
      return;
    }
    const texts = request;
    try {
      const results: Float32Array[] = [];
      for (const text of texts) results.push(await embed(text));
      parentPort?.postMessage(results, []);
    } catch {
      parentPort?.postMessage(null, []);
    }
  });
}
void start();
