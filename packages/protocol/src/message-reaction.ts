import { z } from "zod";

/** Small, explicit palette for Lead acknowledgment without an assistant message. */
export const LeadMessageReactionSchema = z.enum(["👍", "✅", "❤️", "🎉", "😂", "👀"]);
export type LeadMessageReaction = z.infer<typeof LeadMessageReactionSchema>;
