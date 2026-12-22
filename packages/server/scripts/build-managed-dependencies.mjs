import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isBuiltin } from "node:module";
import ts from "typescript";

// These modules are loaded directly by the daemon. Copy their entire local import graph.
const entries = [
  "project-dependency-preparation.mjs",
  "automatic-project-dependency-donor.mjs",
  "verify-task-dependencies.mjs",
  "dev-update-store.mjs",
];

export async function copyManagedDependencies(
  output,
  source = new URL("../../../scripts/", import.meta.url),
) {
  const files = new Set(entries);
  await fs.mkdir(output, { recursive: true });
  for (const name of files) {
    const input = new URL(name, source);
    const stat = await fs.lstat(input);
    if (!stat.isFile()) throw Error("Expected a regular dependency module: " + name);
    const body = await fs.readFile(input, "utf8");
    for (const { fileName } of ts.preProcessFile(body, true, true).importedFiles) {
      if (isBuiltin(fileName)) continue;
      if (!/^\.\/[\w.-]+\.mjs$/.test(fileName))
        throw Error("Unsupported managed dependency import in " + name + ": " + fileName);
      files.add(fileName.slice(2));
    }
    await fs.copyFile(input, new URL(name, output));
  }
  for (const name of entries) await import(new URL(name, output).href);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await copyManagedDependencies(new URL("../dist/scripts/managed-dependencies/", import.meta.url));
}
