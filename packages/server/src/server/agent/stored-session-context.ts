import { z } from "zod";
import type { AgentUsage, AgentSessionConfig, AgentPersistenceHandle } from "./agent-sdk-types.js";

export const StoredSessionContextSchema = z.object({
  provider: z.string().min(1),
  sessionId: z.string().min(1),
  model: z.string().nullable(),
  contextWindowUsedTokens: z.number().int().nonnegative(),
  contextWindowMaxTokens: z.number().int().positive(),
});

type StoredSessionContext = z.infer<typeof StoredSessionContextSchema>;

interface SessionContextBinding {
  provider: string;
  sessionId: string;
  model: string | null;
}

export function captureStoredSessionContext(
  usage: AgentUsage | undefined,
  binding: SessionContextBinding | null,
): StoredSessionContext | undefined {
  if (!binding || !usage) return undefined;
  const parsed = StoredSessionContextSchema.safeParse({
    ...binding,
    contextWindowUsedTokens: usage.contextWindowUsedTokens,
    contextWindowMaxTokens: usage.contextWindowMaxTokens,
  });
  return parsed.success ? parsed.data : undefined;
}

export function readStoredSessionContext(
  snapshot: StoredSessionContext | undefined,
  binding: SessionContextBinding | null,
): AgentUsage | undefined {
  if (
    !snapshot ||
    !binding ||
    snapshot.provider !== binding.provider ||
    snapshot.sessionId !== binding.sessionId ||
    snapshot.model !== binding.model
  )
    return undefined;
  const { contextWindowUsedTokens, contextWindowMaxTokens } = snapshot;
  return { contextWindowUsedTokens, contextWindowMaxTokens };
}

export function withoutSessionContext(usage: AgentUsage | undefined): AgentUsage | undefined {
  if (!usage) return undefined;
  const { contextWindowUsedTokens: _used, contextWindowMaxTokens: _max, ...rest } = usage;
  return rest;
}

/** A usage event without a measurement (e.g. a failed turn's billing counters)
 * is not an instruction to erase the prior measured context. */
export function mergeSessionUsage(
  previous: AgentUsage | undefined,
  event: AgentUsage,
  contextReset = false,
): AgentUsage {
  const { contextWindowUsedTokens: used, contextWindowMaxTokens: max, ...rest } = event;
  const next = { ...(contextReset ? withoutSessionContext(previous) : previous), ...rest };
  const validUsed = used !== undefined && Number.isSafeInteger(used) && used >= 0;
  const validMax = max !== undefined && Number.isSafeInteger(max) && max > 0;
  if (validMax && max !== next.contextWindowMaxTokens && !validUsed)
    delete next.contextWindowUsedTokens;
  if (validMax) next.contextWindowMaxTokens = max;
  if (validUsed) next.contextWindowUsedTokens = used;
  return next;
}

/** Both daemon resume and in-process refresh must validate the same binding.
 * The measured capacity is launch-only and never a persisted model override. */
export function resumeContextConfig(
  config: AgentSessionConfig,
  handle: AgentPersistenceHandle,
  source?: {
    lastSessionContext?: StoredSessionContext;
    lastUsage?: AgentUsage;
    config?: { model?: string | null } | null;
    persistence?: AgentPersistenceHandle | null;
  } | null,
): AgentSessionConfig {
  if (handle.provider !== "claude") return config;
  const binding = {
    provider: handle.provider,
    sessionId: handle.sessionId,
    model: config.model ?? null,
  };
  const snapshot =
    source?.lastSessionContext ??
    captureStoredSessionContext(
      source?.lastUsage,
      source?.persistence
        ? {
            provider: source.persistence.provider,
            sessionId: source.persistence.sessionId,
            model: source.config?.model ?? null,
          }
        : null,
    );
  const resumedContextWindow = readStoredSessionContext(snapshot, binding)?.contextWindowMaxTokens;
  return { ...config, resumedContextWindow: resumedContextWindow ?? undefined };
}
