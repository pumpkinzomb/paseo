import { readFile } from "node:fs/promises";
import { parentPort } from "node:worker_threads";
import { Tokenizer } from "@huggingface/tokenizers";
import { env, InferenceSession, Tensor } from "onnxruntime-web";

const asset = (name: string) => readFile(new URL(name, import.meta.url));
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
  parentPort?.on("message", async (texts: string[]) => {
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
