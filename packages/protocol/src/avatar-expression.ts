import { z } from "zod";

export const AVATAR_EXPRESSIONS = [
  "neutral",
  "soft-smile",
  "bright-smile",
  "eyes-smile",
  "wink",
  "shy",
  "sad",
  "mild-angry",
  "smile",
  "amused",
  "laugh",
  "surprise",
  "concerned",
  "pout",
  "blink",
] as const;

export const AvatarExpressionInputSchema = z
  .object({
    expression: z.enum(AVATAR_EXPRESSIONS),
    strength: z.number().finite().min(0).max(1).optional(),
    duration: z.number().finite().min(0.2).max(8).optional(),
  })
  .strict();
export type AvatarExpressionInput = z.infer<typeof AvatarExpressionInputSchema>;

/** A transient, host-authored cue. IDs and turn identity are never supplied by the model. */
export const AvatarExpressionCueSchema = z.object({
  generation: z.string().uuid(),
  sequence: z.number().int().positive(),
  turnId: z.string().min(1),
  nativeCallId: z.string().uuid().optional(),
  expression: z.enum(AVATAR_EXPRESSIONS),
  strength: z.number().finite().min(0).max(1),
  durationMs: z.number().int().min(200).max(8000),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});
export type AvatarExpressionCue = z.infer<typeof AvatarExpressionCueSchema>;

/** Authenticated renderer lease; strings contain identity only, never model instructions. */
export const AvatarPresenceInputSchema = z
  .object({
    leaseId: z.string().uuid(),
    sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    agentId: z.guid(),
    leadAgentId: z.guid(),
    workspaceId: z.string().min(1).max(200),
    active: z.boolean(),
    nativeExpressions: z.boolean().optional(),
    // Intentional interaction proof for a visible static/closed view, never analysis permission.
    interactionOnly: z.boolean().optional(),
  })
  .strict();
export type AvatarPresenceInput = z.infer<typeof AvatarPresenceInputSchema>;
