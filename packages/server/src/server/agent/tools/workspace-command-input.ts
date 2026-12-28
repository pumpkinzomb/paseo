import {
  workspaceCommand,
  workspaceTimeout,
  workspaceLimits,
} from "@getpaseo/protocol/workspace-limits";
import { z } from "zod";
import { workspaceFileActionSchema } from "../providers/workspace-file-actions.js";
import { PaseoToolInputError } from "./types.js";

const [list, read, patch, create, replace, copy, remove, removeDirectory] =
  workspaceFileActionSchema.options;
const digest = {
  expectedSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
};
const files = z.discriminatedUnion("action", [
  list,
  read.safeExtend({
    offset: z
      .number()
      .int()
      .min(0)
      .max(workspaceLimits.readBytes + 1)
      .optional()
      .describe("First line, one-based. Zero also starts at line one."),
    limit: read.shape.startLine,
  }),
  patch.safeExtend(digest),
  create,
  replace.safeExtend(digest),
  copy.safeExtend(digest),
  remove.safeExtend(digest),
  removeDirectory,
]);
export const workspaceCommandInput = z.strictObject({
  command: workspaceCommand.optional(),
  cmd: workspaceCommand.optional(),
  description: z.string().max(1024).optional(),
  timeout_ms: workspaceTimeout.optional(),
  background: z.boolean().optional(),
  runInBackground: z.boolean().optional(),
  timeoutMs: workspaceTimeout.optional(),
  timeout: workspaceTimeout.optional(),
  run_in_background: z.boolean().optional(),
  jobId: z.uuid().optional(),
  fileAction: files.optional(),
  serverId: z.string().min(1).max(256).optional(),
  projectId: z.string().min(1).max(256).optional(),
  workspaceId: z.string().min(1).max(256).optional(),
  expectedSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  projectTaskId: z.uuid().optional(),
});
type Input = z.infer<typeof workspaceCommandInput>;
function single<T>(key: string, ...values: (T | undefined)[]) {
  const defined = values.filter((v) => v !== undefined);
  if (new Set(defined).size > 1)
    throw new PaseoToolInputError("Conflicting values for " + key + ".");
  return defined[0] as T | undefined;
}
function normalizeFile(raw: Input) {
  const file = raw.fileAction;
  if (file?.action === "read") {
    const { offset, limit, ...rest } = file;
    const startLine = single(
      "startLine",
      rest.startLine,
      offset === undefined ? undefined : Math.max(1, offset),
    );
    const endLine = single(
      "endLine",
      rest.endLine,
      limit === undefined ? undefined : (startLine ?? 1) + limit - 1,
    );
    return read.parse({ ...rest, startLine, endLine });
  }
  if (file && "expectedSha256" in file) {
    const canonical = { ...file };
    delete canonical.expectedSha256;
    return workspaceFileActionSchema.parse(canonical);
  }
  return file;
}
export function normalizeCommandInput(raw: Input) {
  const { jobId, serverId, workspaceId, projectId, projectTaskId } = raw;
  if (jobId) {
    if (Object.entries(raw).some(([key, v]) => key !== "jobId" && v !== undefined))
      throw new PaseoToolInputError("Use jobId alone.");
    return { lookup: jobId };
  }
  const command = single("command", raw.command, raw.cmd);
  const background = single(
    "run_in_background",
    raw.run_in_background,
    raw.runInBackground,
    raw.background,
  );
  let timeoutMs = single("timeoutMs", raw.timeoutMs, raw.timeout_ms, raw.timeout);
  const expectedSha256 = single(
    "expectedSha256",
    raw.expectedSha256,
    raw.fileAction && "expectedSha256" in raw.fileAction
      ? raw.fileAction.expectedSha256
      : undefined,
  );
  const fileAction = normalizeFile(raw);
  if ((command === undefined) === (fileAction === undefined))
    throw new PaseoToolInputError("Provide exactly one of fileAction or command.");
  if (fileAction && timeoutMs !== undefined)
    throw new PaseoToolInputError("Use timeoutMs only with command.");
  if (background && (!command || expectedSha256))
    throw new PaseoToolInputError("Background execution requires a command only.");
  if (background) timeoutMs ??= workspaceLimits.maximumMs;
  else if ((timeoutMs ?? 0) > workspaceLimits.foregroundMs)
    throw new PaseoToolInputError("For longer commands set run_in_background:true.");
  return {
    write: fileAction?.action !== "read" && fileAction?.action !== "list",
    command,
    timeoutMs,
    background,
    description: raw.description?.replace(/\s+/gu, " ").trim().slice(0, 120),
    fileAction,
    expectedSha256,
    projectTaskId,
    serverId,
    projectId,
    workspaceId,
  };
}
