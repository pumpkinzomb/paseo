import { isActiveProjectAgent, isIndependentLead } from "./project-lead-links.js";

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

interface AutomationProfile {
  modeId: string;
  projectReviewMode?: string;
  // Some providers expose approval as an option independent of their tool mode.
  option?: { key: string; value: string | boolean; enabledByDefault?: boolean };
  customAgentModes?: boolean;
}

// One entry supplies both the live permission check and the destination defaults.
// Never infer automation from a model ID, a tool name or an unknown provider.
const profiles = new Map<string, AutomationProfile>([
  ["codex", { modeId: "auto-review", projectReviewMode: "project-write" }],
  ["claude", { modeId: "auto" }],
  [
    "cursor",
    {
      modeId: "agent",
      option: { key: "cursor_approval_mode", value: "auto_review", enabledByDefault: true },
    },
  ],
  [
    "opencode",
    {
      modeId: "build",
      option: { key: "auto_accept", value: true },
      customAgentModes: true,
    },
  ],
]);
export const automationProviders = Object.freeze([...profiles.keys()]);

export function automaticManagerTools(
  record: RecordView,
  provider: string,
  mode: string | null | undefined,
  options?: Record<string, unknown>,
  projectAutoReview = false,
) {
  if (!managementRecord(record) || mode === "plan" || mode === "read-only") return false;
  const profile = profiles.get(provider);
  if (!profile) return false;
  if (mode !== profile.modeId && !profile.customAgentModes) {
    return Boolean(
      projectAutoReview && profile.projectReviewMode && mode === profile.projectReviewMode,
    );
  }
  const option = profile.option;
  if (!option) return true;
  const value = options?.[option.key];
  return value === undefined ? option.enabledByDefault === true : value === option.value;
}

// Translate execution intent only. Never forward arbitrary provider-specific options.
export function automaticSwitchDefaults(
  record: RecordView,
  provider: string,
  mode: string | null | undefined,
  options: Record<string, unknown> | undefined,
  target: string,
): { modeId: string; providerOptions?: Record<string, boolean | string> } | undefined {
  const profile = profiles.get(target);
  if (
    !profile ||
    !automaticManagerTools(
      record,
      provider,
      mode,
      options,
      record.labels?.["paseo.project-auto-review"] === "true",
    )
  )
    return;
  const { modeId, option } = profile;
  return option ? { modeId, providerOptions: { [option.key]: option.value } } : { modeId };
}
