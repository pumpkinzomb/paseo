import { z } from "zod";
export const inputSchema = z
  .object({
    store: z.enum(["env", "file", "sqlite", "keychain"]),
    locator: z.string().min(1),
    expectedAccountKey: z.string().min(1).max(128).optional(),
  })
  .strict();
export type UsageInput = z.infer<typeof inputSchema>;
