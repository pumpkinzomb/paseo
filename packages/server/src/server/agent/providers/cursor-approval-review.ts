import { isAbsolute } from "node:path";
import type { PermissionOption } from "@agentclientprotocol/sdk";
import type { AgentOptionControl } from "../agent-sdk-types.js";

export const CURSOR_APPROVAL_MODE = "cursor_approval_mode";

export const CURSOR_APPROVAL_CONTROL = {
  type: "select",
  key: CURSOR_APPROVAL_MODE,
  label: "Approval",
  description: "Paseo reviews Cursor tool requests against existing permissions.",
  tooltip: "Choose how Paseo handles Cursor approval requests",
  icon: "shield-check",
  choices: [
    { value: "auto_review", label: "Auto review" },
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

/** This adapter can be replaced by a native Cursor review capability when one is exposed. */
export function reviewCursorApproval(input: {
  mode: CursorApprovalMode;
  exactAuthorizedMcpCall: boolean;
  options: readonly PermissionOption[];
}): PermissionOption | undefined {
  // Native tools with incomplete or unenforced targets stay manual. An approval
  // title or a tool's presentation category is not proof of scope.
  if (input.mode !== "auto_review" || !input.exactAuthorizedMcpCall) return;
  return input.options.find(({ kind }) => kind === "allow_once");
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
