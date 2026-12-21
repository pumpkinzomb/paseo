const path = require("node:path");
exports.default = async function prepareMemory() {
  const { prepareMemoryWorker } = await import("../../server/scripts/build-memory-worker.mjs");
  await prepareMemoryWorker(path.join(__dirname, "../dist/local-memory"));
};
