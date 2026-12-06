import { SendAgentMessageRequestSchema } from "@getpaseo/protocol/messages";
import { z } from "zod";

export const QueuedContextInputSchema = z.object({
  request: SendAgentMessageRequestSchema.refine(
    (request) =>
      Boolean(request.messageId) && !request.sourceAgentId && !request.sourceAgentServerId,
  ),
  provider: z.string().min(1),
  sessionId: z.string().min(1),
  queuedAt: z.number().int().nonnegative(),
});

export type QueuedContextInput = z.infer<typeof QueuedContextInputSchema>;
