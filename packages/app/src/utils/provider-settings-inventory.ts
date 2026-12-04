export interface ProviderInventoryGroup {
  providerId: string;
  profileIds: string[];
}

type ProviderSettings = Readonly<Record<string, { extends?: string } | undefined>>;

/** Accounts and execution variants are configurations of their underlying provider. */
export function groupProviderSettings(
  providerIds: readonly string[],
  settings: ProviderSettings | undefined,
): ProviderInventoryGroup[] {
  const available = new Set(providerIds);
  const groups = new Map<string, ProviderInventoryGroup>();
  for (const providerId of available) {
    const parent = settings?.[providerId]?.extends;
    // ACP catalog entries represent distinct executables, not account aliases.
    if (!parent || parent === providerId || parent === "acp")
      groups.set(providerId, { providerId, profileIds: [] });
  }
  for (const providerId of available) {
    const parent = settings?.[providerId]?.extends;
    if (parent && parent !== providerId && parent !== "acp")
      groups.get(parent)?.profileIds.push(providerId);
  }
  return Array.from(groups.values());
}
