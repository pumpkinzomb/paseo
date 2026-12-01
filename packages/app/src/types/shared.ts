import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";

/**
 * Pending permission structure
 * Uses actual ACP types instead of any
 */
export interface PendingPermission {
  key: string;
  agentId: string;
  request: AgentPermissionRequest;
  /** Local receipt time; never bind an old chat question to a newer request. */
  firstSeenAt?: number;
}

// Agent info interface is provided by SessionContext's Agent type
