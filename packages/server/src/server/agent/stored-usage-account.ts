import path from "node:path";
import { z } from "zod";
import type { AgentUsageSession } from "./agent-sdk-types.js";

const Identity = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
const file = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => path.isAbsolute(value));
const name = z.string().regex(/^[A-Za-z0-9 ._-]{1,256}$/);
const route = z.union([
  z
    .object({ store: Identity, path: file, credentialId: z.number().int().positive().optional() })
    .strict(),
  z.object({ store: z.literal("keychain"), service: name, account: name }).strict(),
]);
// Claude verifies the account again before reading usage. Keep its native input
// shape so reloading a stored profile cannot drop the expected identity.
const ClaudeLocatorInput = z
  .object({
    route: z.union([
      z.object({ store: z.literal("claude"), path: file }).strict(),
      z.object({ store: z.literal("keychain"), service: name, account: name }).strict(),
    ]),
    accountKey: Identity,
  })
  .strict();
const LocatorInput = z.union([
  ClaudeLocatorInput,
  z.object({ route, expectedAccountKey: Identity }).strict(),
  z
    .object({ store: z.enum(["file", "sqlite"]), locator: file, expectedAccountKey: Identity })
    .strict(),
  z.object({ store: z.literal("keychain"), locator: name, expectedAccountKey: Identity }).strict(),
]);

const UsageAccountLocatorSchema = z
  .object({
    sourceId: Identity,
    accountKey: Identity,
    input: LocatorInput,
  })
  .strict()
  .refine(({ sourceId, accountKey, input }) =>
    "accountKey" in input
      ? sourceId === "claude" && accountKey === input.accountKey
      : accountKey === input.expectedAccountKey,
  );
export type UsageAccountLocator = z.infer<typeof UsageAccountLocatorSchema>;

export const StoredUsageAccountsSchema = z
  .object({
    provider: z.string().min(1),
    sessionId: z.string().min(1),
    locators: z.array(UsageAccountLocatorSchema).min(1).max(16),
  })
  .strict();

export function parseUsageAccountLocator(sourceId: string, id: string, input: unknown) {
  // Only a source that opted in to verifying the same account at fetch time may
  // offer one of these locators. No arbitrary plugin payload or env is stored.
  if (!id.startsWith(sourceId + ":")) return undefined;
  const result = UsageAccountLocatorSchema.safeParse({
    sourceId,
    accountKey: id.slice(sourceId.length + 1),
    input,
  });
  return result.success ? result.data : undefined;
}

export type UsageLaunchIdentity = Pick<AgentUsageSession, "sessionKey" | "provider" | "model">;

export function usageLaunchIdentity(session: UsageLaunchIdentity) {
  return JSON.stringify([session.sessionKey, session.provider, session.model ?? null]);
}

export function isSameUsageLaunch(
  actual: UsageLaunchIdentity | null,
  expected: UsageLaunchIdentity,
) {
  return actual != null && usageLaunchIdentity(actual) === usageLaunchIdentity(expected);
}
