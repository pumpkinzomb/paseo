/** Scope the sidebar directory only. Remote transport and host registration stay shared. */
export function resolveSidebarHostScope({
  serverIds,
  hostFilters,
  registryLoaded,
  desktop,
  localServerId,
}: {
  serverIds: string[];
  hostFilters: readonly string[];
  registryLoaded: boolean;
  desktop: boolean;
  localServerId: string | null;
}): string[] {
  if (desktop) {
    // The desktop has one visible host at a time. Ignore legacy multi-host filters.
    const selected = hostFilters.length === 1 ? hostFilters[0] : undefined;
    if (selected && serverIds.includes(selected)) return [selected];
    if (selected && !registryLoaded) return [];
    // Never guess the local host from registry ordering or briefly expose remote rows.
    return localServerId && serverIds.includes(localServerId) ? [localServerId] : [];
  }

  if (hostFilters.length === 0) return serverIds;
  const selected = new Set(hostFilters);
  const matched = serverIds.filter((id) => selected.has(id));
  return registryLoaded && matched.length === 0 ? serverIds : matched;
}
