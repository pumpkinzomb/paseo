import { useSessionStore } from "@/stores/session-store";
import { useShallow } from "zustand/shallow";
import { shouldUseDesktopDaemon } from "@/desktop/daemon/desktop-daemon";
import { useLocalDaemonServerIdState } from "./use-is-local-daemon";
import { resolveSidebarHostScope } from "./sidebar-host-scope";

import { useHostFeatureAvailabilityMap } from "@/runtime/host-features";
import { useCallback, useEffect, useMemo } from "react";
import {
  useSettledCachedDirectoryServerIds,
  useWorkspaceDirectoryServerIds,
  useWorkspaceStructure,
} from "@/stores/session-store-hooks";
import { getHostRuntimeStore, useHostRegistryLoaded, useHosts } from "@/runtime/host-runtime";
import { resolveProjectSort } from "@/components/sidebar/sidebar-sort";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import {
  createSidebarWorkspacePlacementSelector,
  computeSidebarOrderUpdates,
  deriveSidebarLoadingState,
  type SidebarProjectEntry,
  type SidebarWorkspacePlacement,
} from "./sidebar-workspaces-view-model";

export {
  appendMissingOrderKeys,
  applyStoredOrdering,
  buildSidebarProjectsFromHostProjects,
  buildSidebarProjectsFromStructure,
  createSidebarWorkspaceEntry,
  buildSidebarWorkspacePlacementModel,
  computeSidebarOrderUpdates,
  deriveProjectStatusBucket,
  deriveSidebarLoadingState,
  shouldShowSidebarHostLabels,
  type SidebarLoadingState,
  type SidebarOrderUpdates,
  type SidebarPlacementStructure,
  type SidebarStatusWorkspacePlacement,
  type SidebarWorkspacePlacement,
  type SidebarWorkspacePlacementModel,
  type SidebarProjectEntry,
  type SidebarStateBucket,
  type SidebarWorkspaceEntry,
} from "./sidebar-workspaces-view-model";

const EMPTY_ORDER: string[] = [];
const EMPTY_PROJECTS: SidebarProjectEntry[] = [];
const EMPTY_WORKSPACES: SidebarWorkspacePlacement[] = [];
const EMPTY_PROJECT_NAMES = new Map<string, string>();

export function formatRegisteredHostIdsKey(hosts: readonly { serverId: string }[]): string {
  if (hosts.length === 0) return "";
  return hosts.map((host) => host.serverId).join("\0");
}

export interface SidebarWorkspacesListResult {
  workspaceSortSupported: boolean;
  workspacePlacements: SidebarWorkspacePlacement[];
  projects: SidebarProjectEntry[];
  /** Workspaces that belong to no project, across every host, in the active sort. */
  unownedWorkspaces: SidebarWorkspacePlacement[];
  projectNamesByViewKey: Map<string, string>;
  isLoading: boolean;
  isInitialLoad: boolean;
  isRevalidating: boolean;
  registeredHostIdsKey: string;
  allCachedDirectoriesSettled: boolean;
  refreshAll: () => void;
}

export function useSidebarWorkspacesList(options?: {
  hostFilters?: readonly string[];
  enabled?: boolean;
  demandEnabled?: boolean;
}): SidebarWorkspacesListResult {
  const runtime = getHostRuntimeStore();
  const allHosts = useHosts();
  const hostRegistryLoaded = useHostRegistryLoaded();
  const allServerIds = useMemo(() => allHosts.map((h) => h.serverId), [allHosts]);

  const storeHostFilters = useSidebarViewStore((state) => state.hostFilters);
  const hostFilters = options?.hostFilters ?? storeHostFilters;
  const reconcileHostFilters = useSidebarViewStore((state) => state.reconcileHostFilters);
  const clearHostFilters = useSidebarViewStore((state) => state.clearHostFilters);
  const isActive = options?.enabled !== false;
  const desktop = shouldUseDesktopDaemon();
  const localDaemon = useLocalDaemonServerIdState();
  const localServerId = localDaemon.status === "resolved" ? localDaemon.serverId : null;
  const isDemandActive = options?.demandEnabled ?? isActive;

  const serverIds = useMemo(
    () =>
      resolveSidebarHostScope({
        serverIds: allServerIds,
        hostFilters,
        registryLoaded: hostRegistryLoaded,
        desktop,
        localServerId,
      }),
    [allServerIds, hostFilters, hostRegistryLoaded, desktop, localServerId],
  );
  useEffect(() => {
    if (!isDemandActive) return;
    const releases = serverIds.map((serverId) => runtime.acquireDirectoryDemand(serverId));
    return () => releases.forEach((release) => release());
  }, [isDemandActive, runtime, serverIds]);

  useEffect(() => {
    if (!hostRegistryLoaded) {
      return;
    }
    if (desktop && storeHostFilters.length > 1) clearHostFilters();
    else reconcileHostFilters(allServerIds);
  }, [
    allServerIds,
    hostRegistryLoaded,
    desktop,
    storeHostFilters,
    clearHostFilters,
    reconcileHostFilters,
  ]);

  const persistedProjectOrder = useSidebarOrderStore((state) => state.projectOrder ?? EMPTY_ORDER);

  const directoryServerIds = useWorkspaceDirectoryServerIds(serverIds);
  const settledCacheServerIds = useSettledCachedDirectoryServerIds(serverIds);

  const workspaceSort = useSidebarViewStore((state) => state.workspaceSort);
  const groupMode = useSidebarViewStore((state) => state.groupMode);
  const sortSupport = useHostFeatureAvailabilityMap(directoryServerIds, "workspaceSortTimes");
  // Cached workspaces are visible before their host sends server info.
  const workspaceSortSupported = ![...sortSupport.values()].includes(false);
  const projectSort = resolveProjectSort(workspaceSort);
  const sort =
    groupMode === "project" && (projectSort === "manual" || workspaceSortSupported)
      ? projectSort
      : undefined;
  const { projects: hostProjects, unownedWorkspaceKeys } = useWorkspaceStructure(
    directoryServerIds,
    sort,
  );

  const coordinatorKeys = useSessionStore(
    useShallow((state) => {
      const keys = new Set<string>();
      for (const id of directoryServerIds) {
        const session = state.sessions[id];
        if (!session) continue;
        for (const ws of session.workspaces.values()) {
          if (ws.personalCoordinator) keys.add(id + ":" + ws.id);
        }
        // Label updates can arrive before the refreshed workspace descriptor.
        for (const agent of session.agents.values()) {
          if (agent.workspaceId && agent.labels?.["neko.coordinator"] === "true")
            keys.add(id + ":" + agent.workspaceId);
        }
      }
      return keys;
    }),
  );
  const selectPlacements = useMemo(createSidebarWorkspacePlacementSelector, []);
  const sidebarModel = useMemo(
    () =>
      selectPlacements({
        projects: hostProjects,
        coordinatorKeys,
        unownedWorkspaceKeys,
        serverIds: directoryServerIds,
      }),
    [coordinatorKeys, directoryServerIds, hostProjects, selectPlacements, unownedWorkspaceKeys],
  );

  const projects = sidebarModel.projects.length > 0 ? sidebarModel.projects : EMPTY_PROJECTS;
  const unownedWorkspaces =
    sidebarModel.unownedWorkspaces.length > 0 ? sidebarModel.unownedWorkspaces : EMPTY_WORKSPACES;
  const workspacePlacements =
    sidebarModel.workspaces.length > 0 ? sidebarModel.workspaces : EMPTY_WORKSPACES;
  const projectNamesByViewKey =
    sidebarModel.projectNamesByViewKey.size > 0
      ? sidebarModel.projectNamesByViewKey
      : EMPTY_PROJECT_NAMES;

  useEffect(() => {
    const orderStore = useSidebarOrderStore.getState();
    const updates = computeSidebarOrderUpdates({
      projects,
      persistedProjectOrder,
      getWorkspaceOrder: sort === "manual" ? orderStore.getWorkspaceOrder : undefined,
    });

    if (updates.projectOrder) {
      orderStore.setProjectOrder(updates.projectOrder);
    }
    for (const update of updates.workspaceOrders) {
      orderStore.setWorkspaceOrder(update.projectViewKey, update.order);
    }
  }, [persistedProjectOrder, projects, sort]);

  const refreshAll = useCallback(() => {
    if (!isActive) return;
    for (const serverId of serverIds) {
      void runtime.refreshDirectories(serverId).catch((error) => {
        console.error("[WorkspaceFetch][sidebar-refresh] failed", {
          serverId,
          error,
        });
      });
    }
  }, [isActive, runtime, serverIds]);

  const registeredHostIdsKey = formatRegisteredHostIdsKey(allHosts);
  const allCachedDirectoriesSettled =
    (hostRegistryLoaded || serverIds.length > 0) &&
    settledCacheServerIds.length === serverIds.length;

  const loadingState = deriveSidebarLoadingState({
    isActive,
    hostRegistryLoaded,
    serverIds,
    hydratedServerIds: directoryServerIds,
    hasProjects: projects.length > 0 || unownedWorkspaces.length > 0,
  });
  const waitingForDesktopHost = () =>
    isActive &&
    desktop &&
    serverIds.length === 0 &&
    (localDaemon.status === "loading" || !hostRegistryLoaded);
  if (waitingForDesktopHost()) {
    loadingState.isLoading = true;
    loadingState.isInitialLoad = true;
  }

  const { isLoading, isInitialLoad, isRevalidating } = loadingState;

  // The sidebar model spreads this into the value every sidebar surface reads, so it changes only
  // when one of its fields does.
  return useMemo(
    () => ({
      workspaceSortSupported,
      workspacePlacements,
      projects,
      unownedWorkspaces,
      projectNamesByViewKey,
      isLoading,
      isInitialLoad,
      isRevalidating,
      registeredHostIdsKey,
      allCachedDirectoriesSettled,
      refreshAll,
    }),
    [
      workspaceSortSupported,
      workspacePlacements,
      projects,
      unownedWorkspaces,
      projectNamesByViewKey,
      isLoading,
      isInitialLoad,
      isRevalidating,
      registeredHostIdsKey,
      allCachedDirectoriesSettled,
      refreshAll,
    ],
  );
}
