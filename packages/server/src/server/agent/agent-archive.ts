import { dismissArchivedQuestions } from "./providers/codex/async-questions.js";
import type { AgentPermissionRequest } from "./agent-sdk-types.js";
import type { StoredAgentRecord } from "./agent-storage.js";

// Only explicit conversation archiving can dismiss optional follow-ups.
// Run, role, workspace deletion and ordinary permission checks are separate.
export function hasBlockingArchiveRequest(agent: {
  provider: string;
  pendingPermissions: ReadonlyMap<string, AgentPermissionRequest>;
}) {
  for (const request of agent.pendingPermissions.values()) {
    if (
      agent.provider !== "codex" ||
      request.provider !== "codex" ||
      request.kind !== "question" ||
      request.name !== "request_user_input_async"
    )
      return true;
  }
  return false;
}

export function withArchivedQuestionsDismissed(record: StoredAgentRecord): StoredAgentRecord {
  const handle = record.persistence;
  const questions = handle?.metadata?.asyncQuestions;
  if (handle?.provider !== "codex" || !Array.isArray(questions) || !questions.length) return record;
  return {
    ...record,
    persistence: {
      ...handle,
      metadata: { ...handle.metadata, asyncQuestions: dismissArchivedQuestions(questions) },
    },
  };
}

export type ArchivedStoredAgentRecord = StoredAgentRecord & { archivedAt: string };

interface BuildArchivedAgentRecordOptions {
  archivedAt: string;
  /** When this archive happened. Re-archiving keeps the original archivedAt but still records it. */
  updatedAt: string;
  /** Queued message IDs admitted before this archive whose durable clear is pending. */
  archivedQueueIds?: readonly string[];
}

export function buildArchivedAgentRecord(
  record: StoredAgentRecord,
  options: BuildArchivedAgentRecordOptions,
): ArchivedStoredAgentRecord {
  const archivedQueueIds = Array.from(
    new Set([...(record.archivedQueueIds ?? []), ...(options.archivedQueueIds ?? [])]),
  );
  return {
    ...withArchivedQuestionsDismissed(record),
    archivedAt: options.archivedAt,
    ...(archivedQueueIds.length ? { archivedQueueIds } : {}),
    updatedAt: latestTimestamp(record.updatedAt, options.updatedAt),
    lastStatus: normalizeArchivedStatus(record.lastStatus),
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
  };
}

// Archiving is the agent's latest change. An earlier archive time (an original archive put back
// after a failed unarchive) keeps the newer updatedAt, since clients drop an agent update that is
// older than the one they hold.
function latestTimestamp(current: string, archiveTime: string): string {
  return Date.parse(archiveTime) > Date.parse(current) ? archiveTime : current;
}

function normalizeArchivedStatus(
  status: StoredAgentRecord["lastStatus"],
): StoredAgentRecord["lastStatus"] {
  return status === "running" || status === "initializing" ? "idle" : status;
}
