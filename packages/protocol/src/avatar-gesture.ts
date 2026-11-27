import { z } from "zod";

/** Intentional nonverbal user input. No client-supplied prose, role, or agent address. */
export const AvatarGestureSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("head_stroke"),
    region: z.literal("head"),
    count: z.number().int().min(1).max(8),
    durationMs: z.number().int().min(0).max(5000),
  }),
  z.strictObject({
    kind: z.literal("cheek_poke"),
    region: z.enum(["left_cheek", "right_cheek"]),
    count: z.number().int().min(1).max(8),
    durationMs: z.number().int().min(0).max(5000),
  }),
]);
export type AvatarGesture = z.infer<typeof AvatarGestureSchema>;

export const AvatarGestureInputSchema = z.strictObject({
  leaseId: z.string().uuid(),
  sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  eventId: z.string().uuid(),
  gesture: AvatarGestureSchema,
});
export type AvatarGestureInput = z.infer<typeof AvatarGestureInputSchema>;

/** Durable audit metadata is authored on acceptance by the host. */
export const AvatarGestureAuditSchema = z.strictObject({
  eventId: z.string().uuid(),
  gesture: AvatarGestureSchema,
  receivedAt: z.number().int().nonnegative(),
});
export type AvatarGestureAudit = z.infer<typeof AvatarGestureAuditSchema>;

// COMPAT(avatarActions): added after0.16.5; keep the original gesture enum/RPC
// unchanged so old clients can still parse their known avatarGesture field.
export const AvatarActionSchema = z.discriminatedUnion("kind", [
  ...AvatarGestureSchema.options,
  z.strictObject({
    kind: z.literal("head_pat"),
    region: z.literal("head"),
    count: z.number().int().min(1).max(8),
    durationMs: z.number().int().min(0).max(5000),
  }),
  z.strictObject({
    kind: z.literal("cheek_stroke"),
    region: z.enum(["left_cheek", "right_cheek"]),
    count: z.number().int().min(1).max(8),
    durationMs: z.number().int().min(0).max(5000),
  }),
  z.strictObject({
    kind: z.literal("shoulder_stroke"),
    region: z.enum(["left_shoulder", "right_shoulder"]),
    count: z.number().int().min(1).max(8),
    durationMs: z.number().int().min(0).max(5000),
  }),
]);
export type AvatarAction = z.infer<typeof AvatarActionSchema>;
export const AvatarActionInputSchema = AvatarGestureInputSchema.extend({
  gesture: AvatarActionSchema,
  contextualReply: z.boolean().optional(),
});
export type AvatarActionInput = z.infer<typeof AvatarActionInputSchema>;
export const AvatarActionAuditSchema = AvatarGestureAuditSchema.extend({
  gesture: AvatarActionSchema,
});
export type AvatarActionAudit = z.infer<typeof AvatarActionAuditSchema>;
