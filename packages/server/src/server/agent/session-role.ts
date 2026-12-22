import type { BuiltInToolName } from "./tools/tool-metadata.js";
import { isActiveProjectAgent, isIndependentLead } from "@getpaseo/protocol/project-lead-links";

export const sessionRights = {
  coordinator: { manage: true, personal: true },
  lead: { manage: true, personal: false },
  worker: { manage: false, personal: false },
} as const;
export type SessionRole = keyof typeof sessionRights;
type RecordView = Parameters<typeof isActiveProjectAgent>[0] & {
  labels?: Record<string, string>;
  metadata?: Record<string, unknown>;
};

// Stored classification for targeting and lifecycle operations, not authentication.
// Explicit handoffs take precedence over legacy parent and assistant labels.
export function sessionRole(record: RecordView): SessionRole {
  const role = record.metadata?.["paseo.coordination-role"];
  if (role === "worker") return "worker";
  if (record.labels?.["neko.coordinator"] === "true") return "coordinator";
  if (role === "lead") return "lead";
  if (role != null || !record.labels) return "worker";
  return isIndependentLead({ ...record, labels: record.labels }) ? "lead" : "worker";
}
export function managementRecord(record: RecordView) {
  return isActiveProjectAgent(record) && sessionRights[sessionRole(record)].manage;
}

// Decide at the moment of the request, including after a live lead handoff.
// This is an execution decision, never a persisted grant or a plan answer.
export function automaticManagerTools(
  record: RecordView,
  provider: string,
  mode: string | null | undefined,
  options?: Record<string, unknown>,
  projectAutoReview = false,
) {
  if (!managementRecord(record)) return false;
  switch (provider) {
    case "codex":
      return mode === "auto-review" || (mode === "project-write" && projectAutoReview);
    case "claude":
      return mode === "auto";
    case "cursor":
      return mode === "agent" && (options?.cursor_approval_mode ?? "auto_review") === "auto_review";
    case "opencode":
      return mode !== "plan" && mode !== "read-only" && options?.auto_accept === true;
    default:
      return false;
  }
}

// Exhaustive entry policy. scoped preserves the authenticated host, resource and
// per-request grants. It never grants an agent new privileges.
export const toolPolicies = {
  speak: "scoped",
  browser_list_hosts: "scoped",
  browser_list_tabs: "scoped",
  browser_new_tab: "scoped",
  browser_snapshot: "scoped",
  browser_click: "scoped",
  browser_fill: "scoped",
  browser_wait: "scoped",
  browser_type: "scoped",
  browser_keypress: "scoped",
  browser_navigate: "scoped",
  browser_back: "scoped",
  browser_forward: "scoped",
  browser_reload: "scoped",
  browser_screenshot: "scoped",
  browser_upload: "scoped",
  browser_hover: "scoped",
  browser_select: "scoped",
  browser_drag: "scoped",
  browser_logs: "scoped",
  browser_evaluate: "scoped",
  browser_scroll: "scoped",
  browser_resize: "scoped",
  browser_close_tab: "scoped",
  list_hosts: "scoped",
  create_workspace: "scoped",
  read_paseo_result_page: "scoped",
  list_workspaces: "scoped",
  inspect_local_project: "scoped",
  run_reviewed_workspace_command: "scoped",
  post_passive_lead_note: "scoped",
  list_passive_lead_notes: "scoped",
  edit_delegated_workspace_file: "scoped",
  start_delegated_workspace_script: "scoped",
  inspect_workspace_files: "scoped",
  inspect_workspace_cleanup: "cleanup",
  archive_completed_workspace_checkout: "scoped",
  archive_workspace_conversation: "scoped",
  inspect_workspace: "scoped",
  archive_workspace: "scoped",
  rename_workspace: "scoped",
  update_workspace: "scoped",
  create_agent: "scoped",
  manage_local_workflow: "scoped",
  send_agent_prompt: "scoped",
  subscribe_agent: "scoped",
  unsubscribe_agent: "scoped",
  list_agent_subscriptions: "scoped",
  get_agent_status: "scoped",
  get_agent_activity: "scoped",
  list_agents: "scoped",
  cancel_agent: "scoped",
  archive_agent: "scoped",
  kill_agent: "scoped",
  update_delegated_remote_agent: "scoped",
  session_compaction: "task",
  set_session_model: "scoped",
  update_agent: "scoped",
  set_agent_mode: "scoped",
  list_management_outcomes: "scoped",
  acknowledge_management_outcome: "scoped",
  list_pending_permissions: "review",
  respond_to_permission: "scoped",
  review_remote_permission: "review",
  delegate_project_worker: "scoped",
  list_providers: "scoped",
  list_models: "scoped",
  list_profiles: "scoped",
  inspect_provider: "scoped",
  list_workspace_scripts: "scoped",
  start_workspace_script: "scoped",
  stop_workspace_script: "scoped",
  list_terminals: "scoped",
  create_terminal: "scoped",
  kill_terminal: "scoped",
  capture_terminal: "scoped",
  send_terminal_keys: "scoped",
  get_own_context_status: "scoped",
  consolidate_own_memory: "scoped",
  checkpoint_own_context: "scoped",
  react_to_current_user_message: "scoped",
  ensure_task_dependencies: "task",
  complete_task: "manage",
  list_provider_sessions: "scoped",
  connect_provider_session: "scoped",
  create_project_lead: "scoped",
  request_project_lead_link: "scoped",
  list_project_lead_requests: "scoped",
  respond_to_project_lead_request: "scoped",
  get_worker_handoff_offer: "scoped",
  accept_worker_handoff: "scoped",
  set_session_coordination_role: "scoped",
  list_project_leads: "scoped",
  unlink_project_lead: "scoped",
  report_to_home_lead: "scoped",
  get_home_lead_report_status: "scoped",
  list_linked_lead_reports: "scoped",
  report_project_outcome: "scoped",
  read_project_memory: "scoped",
  read_project_retrospective: "scoped",
  review_project_retrospective: "scoped",
  list_owned_archived_worker_sessions: "scoped",
  delete_owned_worker_session: "scoped",
  external_agent: "external",
  desktop_window: "personal",
  report_paseo_product_gap: "scoped",
  create_schedule: "scoped",
  list_heartbeats: "scoped",
  pause_heartbeat: "scoped",
  resume_heartbeat: "scoped",
  create_heartbeat: "scoped",
  delete_own_schedule: "scoped",
  delete_heartbeat: "scoped",
  list_schedules: "scoped",
  inspect_schedule: "scoped",
  pause_schedule: "scoped",
  resume_schedule: "scoped",
  delete_schedule: "scoped",
  update_schedule: "scoped",
  schedule_logs: "scoped",
  run_schedule_once: "scoped",
  subscribe_change_request: "scoped",
  unsubscribe_change_request: "scoped",
} as const satisfies Record<
  BuiltInToolName,
  "personal" | "manage" | "scoped" | "external" | "task" | "review" | "cleanup"
>;

export interface Binding {
  id?: string;
  bound: boolean;
  lockedCwd?: string | null;
  allowCustomCwd?: boolean;
}
export function isBoundActor(b: Binding) {
  return !!b.id && b.bound && !b.lockedCwd && b.allowCustomCwd !== false;
}
export function toolRight(name: BuiltInToolName, args: unknown, b: Binding, host?: string) {
  const input = (args ?? {}) as {
    action?: string;
    agentId?: string;
    serverId?: string;
    reviewWorkspaceId?: string;
  };
  switch (toolPolicies[name]) {
    case "personal":
      return "personal";
    case "manage":
      return "manage";
    case "external":
      return input.action === "repair_codex" ? "manage" : "personal";
    case "cleanup":
      return input.reviewWorkspaceId ? "manage" : null;
    case "task":
      return (input.serverId && input.serverId !== host) ||
        (input.agentId && input.agentId !== b.id)
        ? "manage"
        : null;
    case "scoped":
    case "review":
      return null; // Exact grants and review proof are checked at the target.
  }
}
