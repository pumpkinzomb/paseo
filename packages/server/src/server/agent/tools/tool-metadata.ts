import {
  BUILTIN_TOOL_GROUPS,
  type BuiltInToolGroup,
  type DaemonPermission,
} from "@getpaseo/protocol/messages";
import type { PaseoToolGroup, PaseoToolScope } from "./types.js";

export interface PaseoToolMetadata {
  readonly group: PaseoToolGroup;
  readonly scope: PaseoToolScope;
  readonly permission: DaemonPermission;
  /** Daemon enforces the authenticated caller's own resource or existing grant. */
  readonly ownerLinkedApproval?: "caller_bound";
  /** Only built-in handlers that enforce these effects server-side may set this. */
  readonly runtimeApproval?:
    | "scoped_read"
    | "session_scoped_read"
    | "daemon_authorized_read"
    | "daemon_authorized_collaboration"
    | "scoped_delivery"
    | "task_setup"
    | "sandboxed_workspace"
    | "owner_delegated";
}

const BUILTIN_TOOL_GROUP_SET: ReadonlySet<string> = new Set(BUILTIN_TOOL_GROUPS);

export function isBuiltInToolGroup(group: PaseoToolGroup): group is BuiltInToolGroup {
  return BUILTIN_TOOL_GROUP_SET.has(group);
}

export function isToolAllowedInScope(
  toolScope: PaseoToolScope,
  catalogScope: "agent" | "top-level",
): boolean {
  return toolScope === "both" || toolScope === catalogScope;
}

export const BUILTIN_TOOL_METADATA = {
  // Voice (internal session-attached)
  speak: { group: "voice", scope: "agent", permission: "workspace.write" },

  // Browser automation (opt-in group, bound to agent workspace)
  browser_list_hosts: { group: "browser", scope: "agent", permission: "workspace.read" },
  browser_list_tabs: { group: "browser", scope: "agent", permission: "workspace.read" },
  browser_read_page: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_new_tab: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_snapshot: { group: "browser", scope: "agent", permission: "workspace.read" },
  browser_click: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_fill: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_wait: { group: "browser", scope: "agent", permission: "workspace.read" },
  browser_type: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_keypress: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_navigate: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_back: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_forward: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_reload: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_screenshot: { group: "browser", scope: "agent", permission: "workspace.read" },
  browser_upload: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_hover: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_select: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_drag: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_logs: { group: "browser", scope: "agent", permission: "workspace.read" },
  browser_evaluate: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_scroll: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_resize: { group: "browser", scope: "agent", permission: "workspace.write" },
  browser_close_tab: { group: "browser", scope: "agent", permission: "workspace.write" },

  // Orchestration (hosts, workspaces, agents, prompts, permissions, providers, scripts, terminals)
  list_hosts: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "both",
    permission: "daemon.read",
  },
  create_workspace: { group: "orchestration", scope: "both", permission: "workspace.manage" },
  read_paseo_result_page: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  list_workspaces: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "both",
    permission: "workspace.read",
  },
  inspect_local_project: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  run_reviewed_workspace_command: {
    runtimeApproval: "sandboxed_workspace",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  post_passive_lead_note: {
    runtimeApproval: "scoped_delivery",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  list_passive_lead_notes: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  edit_delegated_workspace_file: {
    runtimeApproval: "owner_delegated",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  start_delegated_workspace_script: {
    runtimeApproval: "owner_delegated",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  inspect_workspace_files: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  inspect_workspace_cleanup: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  archive_completed_workspace_checkout: {
    runtimeApproval: "owner_delegated",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.manage",
  },
  archive_workspace_conversation: {
    group: "orchestration",
    scope: "agent",
    permission: "workspace.manage",
  },
  inspect_workspace: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "both",
    permission: "workspace.read",
  },
  archive_workspace: { group: "orchestration", scope: "both", permission: "workspace.manage" },
  rename_workspace: { group: "orchestration", scope: "both", permission: "workspace.manage" },
  update_workspace: { group: "orchestration", scope: "both", permission: "workspace.manage" },
  create_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  manage_local_workflow: { group: "orchestration", scope: "agent", permission: "workspace.write" },
  send_agent_prompt: {
    runtimeApproval: "daemon_authorized_collaboration",
    group: "orchestration",
    scope: "both",
    permission: "workspace.write",
  },
  subscribe_agent: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  unsubscribe_agent: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  list_agent_subscriptions: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  get_agent_status: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "both",
    permission: "workspace.read",
  },
  get_agent_activity: {
    runtimeApproval: "daemon_authorized_read",
    group: "orchestration",
    scope: "both",
    permission: "workspace.read",
  },
  list_agents: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "both",
    permission: "workspace.read",
  },
  cancel_agent: {
    runtimeApproval: "daemon_authorized_collaboration",
    group: "orchestration",
    scope: "both",
    permission: "workspace.write",
  },
  archive_agent: {
    runtimeApproval: "owner_delegated",
    group: "orchestration",
    scope: "both",
    permission: "workspace.write",
  },
  kill_agent: { group: "orchestration", scope: "both", permission: "workspace.write" },
  update_delegated_remote_agent: {
    runtimeApproval: "daemon_authorized_collaboration",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  session_compaction: {
    runtimeApproval: "daemon_authorized_collaboration",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  set_session_model: {
    runtimeApproval: "daemon_authorized_collaboration",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  update_agent: {
    runtimeApproval: "daemon_authorized_collaboration",
    group: "orchestration",
    scope: "both",
    permission: "workspace.write",
  },
  set_agent_mode: { group: "orchestration", scope: "both", permission: "workspace.write" },
  list_management_outcomes: {
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
    runtimeApproval: "scoped_read",
  },
  acknowledge_management_outcome: {
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
    runtimeApproval: "scoped_delivery",
  },
  list_pending_permissions: {
    group: "orchestration",
    scope: "both",
    permission: "workspace.read",
    runtimeApproval: "scoped_read",
  },
  respond_to_permission: { group: "orchestration", scope: "both", permission: "workspace.write" },
  review_remote_permission: {
    runtimeApproval: "owner_delegated",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  delegate_project_worker: {
    runtimeApproval: "owner_delegated",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  list_providers: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "both",
    permission: "daemon.read",
  },
  list_models: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "both",
    permission: "daemon.read",
  },
  list_profiles: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "both",
    permission: "daemon.read",
  },
  inspect_provider: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "both",
    permission: "daemon.read",
  },
  list_workspace_scripts: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "both",
    permission: "workspace.read",
  },
  start_workspace_script: { group: "orchestration", scope: "both", permission: "workspace.write" },
  stop_workspace_script: {
    runtimeApproval: "daemon_authorized_collaboration",
    group: "orchestration",
    scope: "both",
    permission: "workspace.write",
  },
  list_terminals: {
    runtimeApproval: "daemon_authorized_read",
    group: "orchestration",
    scope: "both",
    permission: "workspace.read",
  },
  create_terminal: { group: "orchestration", scope: "both", permission: "workspace.write" },
  kill_terminal: { group: "orchestration", scope: "both", permission: "workspace.write" },
  capture_terminal: {
    runtimeApproval: "daemon_authorized_read",
    group: "orchestration",
    scope: "both",
    permission: "workspace.read",
  },
  send_terminal_keys: { group: "orchestration", scope: "both", permission: "workspace.write" },

  // Neko lead delegation, scoped workspace maintenance and provider-session connection
  get_own_context_status: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  organize_own_memory: {
    ownerLinkedApproval: "caller_bound",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  consolidate_own_memory: {
    ownerLinkedApproval: "caller_bound",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  restart_mcp: {
    ownerLinkedApproval: "caller_bound",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  checkpoint_own_context: {
    ownerLinkedApproval: "caller_bound",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  react_to_current_user_message: {
    ownerLinkedApproval: "caller_bound",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  ensure_task_dependencies: {
    runtimeApproval: "task_setup",
    ownerLinkedApproval: "caller_bound",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  work_review: {
    runtimeApproval: "daemon_authorized_collaboration",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  complete_task: {
    ownerLinkedApproval: "caller_bound",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.manage",
  },
  list_provider_sessions: {
    runtimeApproval: "daemon_authorized_read",
    group: "orchestration",
    scope: "both",
    permission: "workspace.read",
  },
  connect_provider_session: {
    group: "orchestration",
    scope: "both",
    permission: "workspace.write",
  },
  create_project_lead: { group: "orchestration", scope: "agent", permission: "workspace.manage" },
  request_project_lead_link: {
    group: "orchestration",
    scope: "agent",
    permission: "workspace.manage",
  },
  list_project_lead_requests: {
    runtimeApproval: "session_scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  respond_to_project_lead_request: {
    group: "orchestration",
    scope: "agent",
    permission: "workspace.manage",
  },
  get_worker_handoff_offer: {
    runtimeApproval: "session_scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  accept_worker_handoff: {
    runtimeApproval: "owner_delegated",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.manage",
  },
  set_session_coordination_role: {
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  list_project_leads: {
    runtimeApproval: "scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  unlink_project_lead: { group: "orchestration", scope: "agent", permission: "workspace.manage" },
  report_to_home_lead: {
    runtimeApproval: "scoped_delivery",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  get_home_lead_report_status: {
    runtimeApproval: "session_scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  list_linked_lead_reports: {
    runtimeApproval: "session_scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  report_project_outcome: {
    runtimeApproval: "scoped_delivery",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  read_project_memory: {
    runtimeApproval: "session_scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  read_project_retrospective: {
    runtimeApproval: "session_scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  review_project_retrospective: {
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },
  list_owned_archived_worker_sessions: {
    runtimeApproval: "session_scoped_read",
    group: "orchestration",
    scope: "agent",
    permission: "workspace.read",
  },
  delete_owned_worker_session: {
    group: "orchestration",
    scope: "agent",
    permission: "workspace.manage",
  },
  external_agent: { group: "orchestration", scope: "agent", permission: "workspace.manage" },
  desktop_window: { group: "orchestration", scope: "agent", permission: "workspace.manage" },
  report_paseo_product_gap: {
    group: "orchestration",
    scope: "agent",
    permission: "workspace.write",
  },

  // Schedules & agent-scoped heartbeats
  create_schedule: { group: "schedules", scope: "both", permission: "automation.manage" },
  list_heartbeats: {
    runtimeApproval: "session_scoped_read",
    group: "schedules",
    scope: "agent",
    permission: "automation.manage",
  },
  pause_heartbeat: {
    // Reversible incident containment. The handler requires a bound session and checks the target type.
    runtimeApproval: "owner_delegated",
    ownerLinkedApproval: "caller_bound",
    group: "schedules",
    scope: "agent",
    permission: "automation.manage",
  },
  resume_heartbeat: {
    ownerLinkedApproval: "caller_bound",
    group: "schedules",
    scope: "agent",
    permission: "automation.manage",
  },
  create_heartbeat: {
    ownerLinkedApproval: "caller_bound",
    group: "schedules",
    scope: "agent",
    permission: "automation.manage",
  },
  delete_own_schedule: {
    runtimeApproval: "owner_delegated",
    group: "schedules",
    scope: "agent",
    permission: "automation.manage",
  },
  delete_heartbeat: { group: "schedules", scope: "agent", permission: "automation.manage" },
  list_schedules: {
    runtimeApproval: "daemon_authorized_read",
    group: "schedules",
    scope: "both",
    permission: "automation.manage",
  },
  inspect_schedule: {
    runtimeApproval: "daemon_authorized_read",
    group: "schedules",
    scope: "both",
    permission: "automation.manage",
  },
  pause_schedule: {
    runtimeApproval: "owner_delegated",
    group: "schedules",
    scope: "both",
    permission: "automation.manage",
  },
  resume_schedule: { group: "schedules", scope: "both", permission: "automation.manage" },
  delete_schedule: { group: "schedules", scope: "both", permission: "automation.manage" },
  update_schedule: { group: "schedules", scope: "both", permission: "automation.manage" },
  schedule_logs: {
    runtimeApproval: "daemon_authorized_read",
    group: "schedules",
    scope: "both",
    permission: "automation.manage",
  },
  run_schedule_once: { group: "schedules", scope: "both", permission: "automation.manage" },

  // Change request watching (PR/MR subscriptions)
  subscribe_change_request: {
    group: "changeRequests",
    scope: "agent",
    permission: "workspace.read",
  },
  unsubscribe_change_request: {
    group: "changeRequests",
    scope: "agent",
    permission: "workspace.read",
  },
} as const satisfies Record<string, PaseoToolMetadata>;

export type BuiltInToolName = keyof typeof BUILTIN_TOOL_METADATA;
