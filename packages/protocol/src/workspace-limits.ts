import { z } from "zod";

export const workspaceLimits = {
  commandBytes: 128 * 1024,
  readBytes: 64 * 1024 * 1024,
  fileBytes: 256 * 1024,
  snippetBytes: 4096,
  pathBytes: 512,
  pathDepth: 48,
  directoryEntries: 3000,
  pageNames: 24,
  pageLines: 100,
  pageEncodedBytes: 2300,
  progressMs: 15000,
  gitHintChars: 512,
  pageResponseChars: 4000,
  outputBytes: 32 * 1024,
  normalMs: 60_000,
  heavyMs: 300_000,
  foregroundMs: 600_000,
  maximumMs: 2 * 60 * 60 * 1000,
  replyGraceMs: 30_000,
} as const;

// Worst case JSON escaping plus the MCP envelope and file metadata.
export const workspaceRequestBytes =
  6 *
    Math.max(
      workspaceLimits.fileBytes,
      workspaceLimits.commandBytes,
      2 * workspaceLimits.snippetBytes,
    ) +
  64 * 1024;

function utf8(bytes: number) {
  return z
    .string()
    .max(bytes)
    .refine(
      (text) =>
        !text.includes("\0") &&
        !/[\uD800-\uDFFF]/u.test(text) &&
        new TextEncoder().encode(text).length <= bytes,
      "Expected valid UTF-8 without NUL, up to " + bytes + " bytes.",
    );
}
export const workspaceCommand = utf8(workspaceLimits.commandBytes).refine(
  (s) => s.trim().length > 0,
  "Specify a non-empty command.",
);
export const workspaceText = utf8(workspaceLimits.fileBytes);
export const workspaceTimeout = z.number().int().min(1).max(workspaceLimits.maximumMs);
export function workspaceDuration(heavy: boolean, requested?: number) {
  if (requested !== undefined) return workspaceTimeout.parse(requested);
  return heavy ? workspaceLimits.heavyMs : workspaceLimits.normalMs;
}
