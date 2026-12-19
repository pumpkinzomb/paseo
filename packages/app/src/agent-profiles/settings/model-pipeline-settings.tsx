import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import {
  PipelineRoleSchema,
  type AgentProfile,
  type PipelineRole,
} from "@getpaseo/protocol/agent-profile";
import { SettingsCard, SettingsCollapsibleRow, SettingsSelect } from "@/components/settings";
import { useSessionStore } from "@/stores/session-store";
import type { AgentProfileListUpdater } from "../internal/profile-write-queue";
import { assignPipelineRole } from "../internal/pipeline-routing";

export function ModelPipelineSettings({
  serverId,
  profiles,
  save,
}: {
  serverId: string;
  profiles: readonly AgentProfile[];
  save: (update: AgentProfileListUpdater) => Promise<boolean>;
}) {
  const supported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.modelPipeline,
  );
  const adaptive = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.adaptivePipeline,
  );
  const callerDefaults = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.pipelineCallerDefaults,
  );
  if (!supported) return null;
  return (
    <PipelineAssignments
      callerDefaults={Boolean(callerDefaults)}
      adaptive={Boolean(adaptive)}
      profiles={profiles}
      save={save}
    />
  );
}

export function PipelineAssignments({
  callerDefaults = false,
  adaptive = true,
  profiles,
  save,
}: {
  callerDefaults?: boolean;
  adaptive?: boolean;
  profiles: readonly AgentProfile[];
  save: (update: AgentProfileListUpdater) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const roles = PipelineRoleSchema.options;
  const fallbackLabel = callerDefaults
    ? t("settings.host.agentProfiles.pipeline.callerAuto")
    : t("settings.host.agentProfiles.pipeline.unset");
  const hint = adaptive
    ? "settings.host.agentProfiles.pipeline.adaptiveHint"
    : "settings.host.agentProfiles.pipeline.hint";
  const options = [
    { value: "", label: fallbackLabel },
    ...(adaptive
      ? profiles
          .filter((profile) => profile.provider.trim())
          .map((profile) => ({
            value: "auto:" + profile.id,
            label: [
              t("settings.host.agentProfiles.pipeline.auto"),
              profile.name,
              profile.provider,
            ].join(" · "),
          }))
      : []),
    ...profiles
      .filter((profile) => profile.model?.trim())
      .map((profile) => ({
        value: "fixed:" + profile.id,
        label: [profile.name, profile.provider, profile.model, profile.thinkingOptionId]
          .filter(Boolean)
          .join(" · "),
      })),
  ];
  const count = roles.filter((role) =>
    profiles.some((profile) => profile.pipelineRoles?.includes(role)),
  ).length;
  return (
    <SettingsCard testID="model-pipeline">
      <SettingsCollapsibleRow
        testID="model-pipeline-roles"
        label={t("settings.host.agentProfiles.pipeline.title")}
        summary={count ? count + " / " + roles.length : fallbackLabel}
        hint={t(callerDefaults ? "settings.host.agentProfiles.pipeline.callerHint" : hint)}
      >
        {roles.map((role) => (
          <RoleSelect key={role} role={role} profiles={profiles} save={save} options={options} />
        ))}
      </SettingsCollapsibleRow>
    </SettingsCard>
  );
}

function RoleSelect({
  role,
  profiles,
  save,
  options,
}: {
  role: PipelineRole;
  profiles: readonly AgentProfile[];
  save: (update: AgentProfileListUpdater) => Promise<boolean>;
  options: { label: string; value: string }[];
}) {
  const { t } = useTranslation();
  const selected = profiles.filter((profile) => profile.pipelineRoles?.includes(role));
  const fallback = selected.length ? t("settings.host.agentProfiles.pipeline.invalid") : "";
  const profile = selected.length === 1 ? selected[0] : undefined;
  const choice =
    profile && (profile.pipelineAutoRoles?.includes(role) ? "auto:" : "fixed:") + profile.id;
  const value = choice && options.some((o) => o.value === choice) ? choice : fallback;
  const select = useCallback(
    (id: string) => {
      if (id && !id.startsWith("auto:") && !id.startsWith("fixed:")) return;
      void save((current) =>
        assignPipelineRole(current, role, id.slice(id.indexOf(":") + 1), id.startsWith("auto:")),
      );
    },
    [role, save],
  );
  return (
    <SettingsSelect
      testID={`pipeline-${role}`}
      label={t(`settings.host.agentProfiles.pipeline.${role}`)}
      options={options}
      value={value}
      onValueChange={select}
    />
  );
}
