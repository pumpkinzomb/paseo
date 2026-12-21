import { build } from "esbuild";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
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
const crossRepo = "https://huggingface.co/cross-encoder/mmarco-mMiniLMv2-L12-H384-v1";
const crossRevision = "1427fd652930e4ba29e8149678df786c240d8825";
// This pinned XLM-R pair model uses the embedding tokenizer's identical vocabulary.
const crossFiles = {
  "model_qint8_arm64.onnx": "1825907d6c1a9001ff78124780bbde20a614a8c3df3b63409cf3c72c6fe5c8b4",
};
function matches(bytes, hash) {
  return bytes && createHash("sha256").update(bytes).digest("hex") === hash;
}
async function asset(dir, name, hash, folder = "", remote = repo, rev = revision) {
  const dest = join(dir, folder, name);
  if (matches(await readFile(dest).catch(() => null), hash)) return;
  let bytes;
  if (process.env.NEKO_MEMORY_MODEL_DIR)
    bytes = await readFile(join(process.env.NEKO_MEMORY_MODEL_DIR, folder, name));
  else {
    const url = remote + "/resolve/" + rev + "/" + (name.endsWith(".onnx") ? "onnx/" : "") + name;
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
  await mkdir(join(dir, "cross"), { recursive: true });
  if (
    !process.env.NEKO_MEMORY_MODEL_DIR ||
    resolve(process.env.NEKO_MEMORY_MODEL_DIR) !== resolve(dir)
  )
    for (const obsolete of ["tokenizer.json", "tokenizer_config.json"])
      await rm(join(dir, "cross", obsolete), { force: true });
  for (const [name, hash] of Object.entries(crossFiles))
    await asset(dir, name, hash, "cross", crossRepo, crossRevision);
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
      "\nMultilingual mMARCO Cross-Encoder (Apache-2.0)\n" +
      crossRepo +
      "/tree/" +
      crossRevision +
      "\nhttps://www.apache.org/licenses/LICENSE-2.0\n",
  );
  await copyFile(
    join(dirname(require.resolve("@huggingface/tokenizers")), "../LICENSE"),
    join(dir, "tokenizers-LICENSE.txt"),
  );
  for (const file of ["onnxruntime.txt", "apache-2.0.txt"])
    await copyFile(join(root, "memory-licenses", file), join(dir, file));
}
