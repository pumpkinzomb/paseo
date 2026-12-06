import { z } from "zod";

export const routeSchema = z.discriminatedUnion("store", [
  z.object({ store: z.enum(["codex", "opencode", "pi"]), path: z.string().min(1) }).strict(),
  z
    .object({
      store: z.literal("opencode-db"),
      path: z.string().min(1),
      credentialId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      store: z.literal("omp"),
      path: z.string().min(1),
      credentialId: z.number().int().positive(),
    })
    .strict(),
]);
export const inputSchema = z.object({
  route: routeSchema,
  expectedAccountKey: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).optional(),
}).strict();
export type CodexUsageInput = z.infer<typeof inputSchema>;
