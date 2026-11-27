import path from "node:path";
import { fileURLToPath } from "node:url";
import { mergeConfig, defineConfig } from "vitest/config";
import base from "../vitest.config";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Validate the real persisted schema before any workspace declarations are built.
export default mergeConfig(
  base,
  defineConfig({
    resolve: {
      alias: [
        {
          find: /^@getpaseo\/plugin\/server$/,
          replacement: path.join(root, "packages/plugin/src/server/index.ts"),
        },
        {
          find: /^@getpaseo\/protocol\/(.*)$/,
          replacement: path.join(root, "packages/protocol/src/$1.ts"),
        },
      ],
    },
    test: {
      include: ["packages/desktop/src/runtime-smoke.test.ts"],
      cache: false,
      maxWorkers: 1,
      pool: "threads",
    },
  }),
);
