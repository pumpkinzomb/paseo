import { build } from "esbuild";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const root = dirname(fileURLToPath(import.meta.url));
const revision = "2c4055b12046f11709e9df2c122e59ffbdc2f900";
const repo = "https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2";
const files = {
  "tokenizer_config.json": "3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2",
  "tokenizer.json": "b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441",
  "model_quantized.onnx": "66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc",
};
function matches(bytes, hash) {
  return bytes && createHash("sha256").update(bytes).digest("hex") === hash;
}
async function asset(dir, name, hash) {
  const dest = join(dir, name);
  if (matches(await readFile(dest).catch(() => null), hash)) return;
  let bytes;
  if (process.env.NEKO_MEMORY_MODEL_DIR)
    bytes = await readFile(join(process.env.NEKO_MEMORY_MODEL_DIR, name));
  else {
    const url =
      repo + "/resolve/" + revision + "/" + (name.endsWith(".onnx") ? "onnx/" : "") + name;
    const res = await fetch(url, { signal: AbortSignal.timeout(180000) });
    if (!res.ok) throw Error("Memory model download failed " + res.status);
    bytes = Buffer.from(await res.arrayBuffer());
  }
  if (!matches(bytes, hash)) throw Error("Unexpected memory model checksum for " + name);
  await writeFile(dest, bytes);
}
export async function prepareMemoryWorker(dir) {
  await mkdir(dir, { recursive: true });
  for (const [name, hash] of Object.entries(files)) await asset(dir, name, hash);
  await build({
    entryPoints: [join(root, "../src/server/agent/embedding-worker.ts")],
    outfile: join(dir, "worker.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    legalComments: "eof",
  });
  const ort = dirname(require.resolve("onnxruntime-web"));
  for (const ext of ["wasm", "mjs"]) {
    const file = "ort-wasm-simd-threaded." + ext;
    await copyFile(join(ort, file), join(dir, file));
  }
  await writeFile(
    join(dir, "NOTICE.txt"),
    "Multilingual MiniLM L12 v2 (Apache-2.0)\n" +
      repo +
      "/tree/" +
      revision +
      "\nhttps://www.apache.org/licenses/LICENSE-2.0\n",
  );
  await copyFile(
    join(dirname(require.resolve("@huggingface/tokenizers")), "../LICENSE"),
    join(dir, "tokenizers-LICENSE.txt"),
  );
  for (const file of ["onnxruntime.txt", "apache-2.0.txt"])
    await copyFile(join(root, "memory-licenses", file), join(dir, file));
}
