import { z } from "zod";

/** Status only. Provider output, prompts, permission bodies and commands are never carried here. */
export const RemoteTaskOutcomeEventSchema = z
  .strictObject({
    id: z.string().regex(/^[a-f0-9]{64}$/u),
    assignmentId: z.uuid(),
    childAgentId: z.uuid(),
    childWorkspaceId: z.string().min(1).max(180),
    event: z.enum(["finished", "errored", "closed", "permission-required", "permission-resolved"]),
    // Provider IDs are opaque: Cursor uses UUIDs; Codex and OpenCode can use prefixed IDs.
    requestId: z.string().min(1).max(512).regex(/^[^\u0000-\u001f\u007f]+$/u).optional(),
    createdAt: z.iso.datetime(),
  })
  .refine(
    ({ event, requestId }) =>
      (event === "permission-required" || event === "permission-resolved") ===
      (requestId !== undefined),
    "Only permission outcomes carry an exact request ID",
  );

export type RemoteTaskOutcomeEvent = z.infer<typeof RemoteTaskOutcomeEventSchema>;

export const MAX_REMOTE_TASK_OUTCOMES = 256;
