import { isAbsolute } from "node:path";
import type { PermissionOption } from "@agentclientprotocol/sdk";
import type { AgentOptionControl } from "../agent-sdk-types.js";

export const CURSOR_APPROVAL_MODE = "cursor_approval_mode";

export const CURSOR_APPROVAL_CONTROL = {
  type: "select",
  key: CURSOR_APPROVAL_MODE,
  label: "Approval",
  description: "Auto approve allows each Cursor tool call once. Plans and choices still ask.",
  tooltip: "Choose how Paseo handles Cursor approval requests",
  icon: "shield-check",
  choices: [
    { value: "auto_review", label: "Auto approve" },
    { value: "manual", label: "Manual review" },
  ],
} satisfies AgentOptionControl;

type CursorApprovalMode = "auto_review" | "manual";

export function resolveCursorApprovalMode(value: unknown): CursorApprovalMode {
  return value === undefined || value === "auto_review" ? "auto_review" : "manual";
}

export function cursorEffectiveApprovalOptions(options: Record<string, unknown> = {}) {
  const { auto_accept: _legacyAutoAccept, ...rest } = options;
  return { ...rest, [CURSOR_APPROVAL_MODE]: resolveCursorApprovalMode(rest[CURSOR_APPROVAL_MODE]) };
}

export type CursorReviewEvidence =
  | { kind: "registered_mcp" }
  | { kind: "native_shell"; outcome: "verified_read" | "unbound_execution" };

export type CursorReviewDecision =
  | { kind: "approve"; option: PermissionOption }
  | { kind: "manual"; reason: "manual_mode" | "unbound_execution" | "missing_single_use_option" };

/** Both ACP sources pass through the same decision. Never select persistent approval. */
export function reviewCursorApproval(input: {
  mode: CursorApprovalMode;
  evidence: CursorReviewEvidence;
  options: readonly PermissionOption[];
}): CursorReviewDecision {
  if (input.mode !== "auto_review") return { kind: "manual", reason: "manual_mode" };
  if (input.evidence.kind === "native_shell" && input.evidence.outcome !== "verified_read") {
    return { kind: "manual", reason: "unbound_execution" };
  }
  const option = input.options.find(({ kind }) => kind === "allow_once");
  return option
    ? { kind: "approve", option }
    : { kind: "manual", reason: "missing_single_use_option" };
}

/**
 * Exact, argument-free reads using OS executables on macOS. This does not run
 * a command and cannot approve interpreter input, pipelines, flags, or paths.
 * Do not derive authority from a native tool title or from a completed receipt.
 */
export function readCursorNativeWorkspaceRead(
  value: unknown,
  cwd: string,
): "/bin/pwd" | "/bin/ls" | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || !isAbsolute(cwd)) return;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "command" && key !== "args" && key !== "cwd"))
    return;
  if (input.cwd !== cwd || !Array.isArray(input.args) || input.args.length !== 0) return;
  if (input.command === "/bin/pwd" || input.command === "/bin/ls") return input.command;
}
