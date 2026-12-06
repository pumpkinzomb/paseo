interface PlacementSnapshot {
  placementEnabled: boolean;
  preferredLocationId: string | null;
  locations: readonly {
    id: string;
    placement: { worktreesRoot: string };
    state?: "connected" | "disconnected" | "unavailable";
  }[];
}

export function isProjectStoragePlacementActive(snapshot: { placementEnabled: boolean }) {
  return snapshot.placementEnabled === true;
}

export function describeNewWorkspaceStorage(snapshot: PlacementSnapshot | null | undefined) {
  if (!snapshot?.preferredLocationId) return null;
  const preferred = snapshot.locations.find(
    (location) => location.id === snapshot.preferredLocationId,
  );
  if (!preferred) return null;
  return {
    active: isProjectStoragePlacementActive(snapshot),
    preferredRoot: preferred.placement.worktreesRoot,
    connected: preferred.state === "connected",
  };
}

/** Storage choice applies to this one owner-selected worktree, not the project or a local folder. */
export function workspaceStorageOverride(input: {
  worktree: boolean;
  eligible: boolean;
  scope: string | null;
  internalScope: string | null;
}): { storageChoice?: "internal" } {
  return input.worktree &&
    input.eligible &&
    input.scope !== null &&
    input.scope === input.internalScope
    ? { storageChoice: "internal" }
    : {};
}
