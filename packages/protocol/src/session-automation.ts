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

// Session review intent survives a role change. Only managementRecord can
// authorize acting as a manager, independently of this provider setting.
export function usesAutomaticReview(
  provider: string,
  mode: string | null | undefined,
  options?: Record<string, unknown>,
  projectAutoReview = false,
) {
  if (!mode || mode === "plan" || mode === "read-only" || mode === "ask") return false;
  const profile = profiles.get(provider);
  if (!profile) return false;
  if (mode !== profile.modeId && !profile.customAgentModes) {
    return projectAutoReview && mode === profile.projectReviewMode;
  }
  const option = profile.option;
  if (!option) return true;
  const value = options?.[option.key];
  return value === undefined ? option.enabledByDefault === true : value === option.value;
}

export function automaticManagerTools(
  record: RecordView,
  provider: string,
  mode: string | null | undefined,
  options?: Record<string, unknown>,
  projectAutoReview = false,
) {
  return (
    managementRecord(record) && usesAutomaticReview(provider, mode, options, projectAutoReview)
  );
}

// A provider's unconditional auto-accept switch isn't a supervised review mode.
export function supervisedReviewMode(provider: string): string | undefined {
  const profile = profiles.get(provider);
  return profile && (!profile.option || profile.option.enabledByDefault)
    ? profile.modeId
    : undefined;
}

export function sessionReviewMode(record: RecordView, provider: string, saved?: string | null) {
  if (saved != null) return saved;
  if (!isActiveProjectAgent(record)) return undefined;
  return supervisedReviewMode(provider);
}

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
    !isActiveProjectAgent(record) ||
    !usesAutomaticReview(
      provider,
      mode,
      options,
      record.labels?.["paseo.project-auto-review"] === "true",
    )
  )
    return;
  if (!managementRecord(record) && !supervisedReviewMode(target)) return;
  const { modeId, option } = profile;
  return option ? { modeId, providerOptions: { [option.key]: option.value } } : { modeId };
}
