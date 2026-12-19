import type { AgentProfile, PipelineRole } from "@getpaseo/protocol/agent-profile";

// A role has one destination. Rebase on the latest queued edit, preserving unrelated roles.
export function assignPipelineRole(
  profiles: readonly AgentProfile[],
  role: PipelineRole,
  id: string,
  automatic = false,
) {
  if (
    id &&
    !profiles.some(
      (profile) =>
        profile.id === id && profile.provider.trim() && (automatic || profile.model?.trim()),
    )
  )
    return null;
  return profiles.map((profile) => {
    const roles = profile.pipelineRoles ?? [];
    const auto = profile.pipelineAutoRoles ?? [];
    const selected = profile.id === id;
    if (!selected && !roles.includes(role) && !auto.includes(role)) return profile;
    const nextAuto = auto.filter((value) => value !== role);
    if (selected && automatic) nextAuto.push(role);
    return {
      ...profile,
      pipelineRoles: selected
        ? [...new Set([...roles, role])]
        : roles.filter((value) => value !== role),
      ...(auto.length || nextAuto.length ? { pipelineAutoRoles: nextAuto } : {}),
    };
  });
}
