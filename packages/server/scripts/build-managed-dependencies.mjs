import fs from "node:fs/promises";
const output = new URL("../dist/scripts/managed-dependencies/", import.meta.url);
await fs.mkdir(output, { recursive: true });
for (const name of [
  "project-dependency-preparation.mjs",
  "project-dependency-staging.mjs",
  "project-dependency-kernel-fence.mjs",
  "owned-task-dependency-scratch.mjs",
  "verify-task-dependencies.mjs",
  "dev-update-dependencies.mjs",
  "dev-update-store.mjs",
  "automatic-project-dependency-donor.mjs",
  "task-pnpm.mjs",
  "dependency-metadata-equivalence.mjs",
])
  await fs.copyFile(new URL("../../../scripts/" + name, import.meta.url), new URL(name, output));
