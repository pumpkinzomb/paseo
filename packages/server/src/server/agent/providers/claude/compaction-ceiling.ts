import { readFile } from "node:fs/promises";
import path from "node:path";
import { paseoCompactionCeiling } from "../../context-compaction-policy.js";
import { claudeConfigDir } from "./project-dir.js";

type JsonMap = Record<string, unknown>;
const object = (value: unknown): JsonMap | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : undefined;
const compactionEnv = [
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
  "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
  "CLAUDE_CODE_DISABLE_1M_CONTEXT",
  "DISABLE_AUTO_COMPACT",
] as const;
function hasCompactionChoice(settings: JsonMap): boolean {
  if (Object.hasOwn(settings, "autoCompactWindow")) return true;
  const models = object(settings.modelSettings);
  if (
    models &&
    Object.values(models).some((model) => Object.hasOwn(object(model) ?? {}, "autoCompactWindow"))
  )
    return true;
  const env = object(settings.env);
  return !!env && compactionEnv.some((key) => Object.hasOwn(env, key));
}

/** Native Claude has its own proven CLI compaction. Set a scoped default, never
 * a global process/user setting or a rewritten model context window. */
export async function resolveClaudeCompactionCeiling(input: {
  maxTokens: number | undefined;
  threshold?: number;
  env: Record<string, string>;
  cwd: string;
  loadFilesystemSettings: boolean;
  settings: unknown;
  extraArgs: Record<string, unknown> | undefined;
}): Promise<number | undefined> {
  const ceiling = paseoCompactionCeiling(input.maxTokens, input.threshold);
  if (
    !ceiling ||
    compactionEnv.some((key) => Object.hasOwn(input.env, key)) ||
    (input.env.ANTHROPIC_BASE_URL &&
      !/^https:\/\/api\.anthropic\.com\/?$/.test(input.env.ANTHROPIC_BASE_URL)) ||
    input.env.CLAUDE_CODE_USE_BEDROCK === "1" ||
    input.env.CLAUDE_CODE_USE_VERTEX === "1" ||
    input.env.CLAUDE_CODE_USE_FOUNDRY === "1" ||
    ["autocompact", "settings"].some((key) => Object.hasOwn(input.extraArgs ?? {}, key)) ||
    typeof input.settings === "string" ||
    hasCompactionChoice(object(input.settings) ?? {})
  )
    return undefined;
  if (input.loadFilesystemSettings) {
    for (const file of [
      path.join(claudeConfigDir(input.env), "settings.json"),
      path.join(input.cwd, ".claude", "settings.json"),
      path.join(input.cwd, ".claude", "settings.local.json"),
    ]) {
      try {
        const settings = object(JSON.parse(await readFile(file, "utf8")));
        if (!settings || hasCompactionChoice(settings)) return undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      }
    }
  }
  return ceiling;
}
