export interface ProviderInventoryGroup {
  providerId: string;
  profileIds: string[];
}

type ProviderSettings = Readonly<Record<string, unknown>>;

function parentProviderId(config: unknown): string | undefined {
  if (!config || typeof config !== "object" || !("extends" in config)) return undefined;
  return typeof config.extends === "string" ? config.extends : undefined;
}

/** Accounts and execution variants are configurations of their underlying provider. */
export function groupProviderSettings(
  providerIds: readonly string[],
  settings: ProviderSettings | undefined,
): ProviderInventoryGroup[] {
  const available = new Set(providerIds);
  const groups = new Map<string, ProviderInventoryGroup>();
  for (const providerId of available) {
    const parent = parentProviderId(settings?.[providerId]);
    // ACP catalog entries represent distinct executables, not account aliases.
    if (!parent || parent === providerId || parent === "acp")
      groups.set(providerId, { providerId, profileIds: [] });
  }
  for (const providerId of available) {
    const parent = parentProviderId(settings?.[providerId]);
    if (parent && parent !== providerId && parent !== "acp")
      groups.get(parent)?.profileIds.push(providerId);
  }
  return Array.from(groups.values());
}


export function readProviderInventory(
  entries: readonly { provider: string; source?: string }[],
  settings: ProviderSettings | undefined,
): ProviderInventoryGroup[] {
  const ids = entries
    .filter(({ provider, source }) => source !== "custom" || settings?.[provider] !== undefined)
    .map(({ provider }) => provider);
  return groupProviderSettings(ids, settings);
}
