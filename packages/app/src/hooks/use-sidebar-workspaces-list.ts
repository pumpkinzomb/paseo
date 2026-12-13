import { useHostFeatureAvailabilityMap } from "@/runtime/host-features";
import { useCallback, useEffect, useMemo } from "react";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useShallow } from "zustand/shallow";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceDirectoryServerIds } from "@/stores/session-store-hooks";
import { workspaceEqualityFns } from "@/stores/session-store-hooks/selectors";
import { useWorkspaceStructure } from "@/stores/session-store-hooks";
import { getHostRuntimeStore, useHostRegistryLoaded, useHosts } from "@/runtime/host-runtime";
import { resolveProjectSort } from "@/components/sidebar/sidebar-sort";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import {
  createSidebarWorkspacePlacementSelector,
  computeSidebarOrderUpdates,
  createSidebarWorkspaceEntry,
  deriveProjectStatusBucket,
  deriveSidebarLoadingState,
  omitUnusedDefaultAssistantProjects,
  type ProjectStatusSession,
  type SidebarProjectEntry,
  type SidebarWorkspaceEntry,
  type SidebarWorkspacePlacement,
} from "./sidebar-workspaces-view-model";
import type { SidebarStateBucket } from "@/utils/sidebar-agent-state";
import { shouldUseDesktopDaemon } from "@/desktop/daemon/desktop-daemon";
import { useLocalDaemonServerIdState } from "./use-is-local-daemon";
import { resolveSidebarHostScope } from "./sidebar-host-scope";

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
  type SidebarStatusWorkspacePlacement,
  type SidebarWorkspacePlacement,
  type SidebarWorkspacePlacementModel,
  type SidebarProjectEntry,
  type SidebarStateBucket,
  type SidebarWorkspaceEntry,
} from "./sidebar-workspaces-view-model";

/**
 * Aggregate status for a project's workspaces, for the collapsed project row.
 *
 * `SidebarProjectEntry` is structural — it carries workspace identity but no status — and
 * `ProjectBlock` is memoized on that stable reference, so the row can't learn about a
 * child's status without its own subscription. Returns a primitive, so status churn in a
 * project only re-renders the row when the aggregate actually moves.
 *
 * Pass `enabled: false` while the project is expanded: the child rows show their own dots
 * and the selector is pure cost.
 */
export function useSidebarProjectStatusBucket(input: {
  workspaces: readonly SidebarWorkspacePlacement[];
  enabled: boolean;
}): SidebarStateBucket | null {
  const { workspaces, enabled } = input;
  const pendingCreateAttempts = useStoreWithEqualityFn(
    useCreateFlowStore,
    (state) => state.pendingByDraftId,
    workspaceEqualityFns.deep,
  );

  const selector = useCallback(
    (state: { sessions: Record<string, ProjectStatusSession | undefined> }) => {
      if (!enabled) return null;
      return deriveProjectStatusBucket({
        workspaces,
        sessions: state.sessions,
        pendingCreateAttempts,
      });
    },
    [enabled, pendingCreateAttempts, workspaces],
  );

  return useStoreWithEqualityFn(useSessionStore, selector, Object.is);
}

const EMPTY_ORDER: string[] = [];
const EMPTY_PROJECTS: SidebarProjectEntry[] = [];
const EMPTY_WORKSPACES: SidebarWorkspacePlacement[] = [];
const EMPTY_PROJECT_NAMES = new Map<string, string>();

export interface SidebarWorkspacesListResult {
  workspaceSortSupported: boolean;
  workspacePlacements: SidebarWorkspacePlacement[];
  projects: SidebarProjectEntry[];
  projectNamesByViewKey: Map<string, string>;
  isLoading: boolean;
  isInitialLoad: boolean;
  isRevalidating: boolean;
  refreshAll: () => void;
}

export function useSidebarWorkspacesList(options?: {
  hostFilters?: readonly string[];
  enabled?: boolean;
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
    if (!isActive) return;
    const releases = serverIds.map((serverId) => runtime.acquireDirectoryDemand(serverId));
    return () => releases.forEach((release) => release());
  }, [isActive, runtime, serverIds]);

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
  const { projects: hostProjects } = useWorkspaceStructure(directoryServerIds, sort);
  const unusedPlaceholders = useSessionStore(useShallow((state) => {
    const keys: string[] = [];
    for (const serverId of directoryServerIds) {
      for (const workspace of state.sessions[serverId]?.workspaces.values() ?? []) {
        if (workspace.unusedDefaultAssistantPlaceholder && !workspace.lastUserMessageAt) {
          keys.push(`${serverId}:${workspace.id}`);
        }
      }
    }
    return keys;
  }));
  const sidebarProjects = useMemo(
    () => omitUnusedDefaultAssistantProjects(hostProjects, new Set(unusedPlaceholders)),
    [hostProjects, unusedPlaceholders],
  );

  const selectPlacements = useMemo(createSidebarWorkspacePlacementSelector, []);
  const sidebarModel = useMemo(
    () => selectPlacements(sidebarProjects),
    [sidebarProjects, selectPlacements],
  );

  const projects = sidebarModel.projects.length > 0 ? sidebarModel.projects : EMPTY_PROJECTS;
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

  const loadingState = deriveSidebarLoadingState({
    isActive,
    serverIds,
    hydratedServerIds: directoryServerIds,
    hasProjects: projects.length > 0,
  });
  if (
    isActive && desktop && serverIds.length === 0 &&
    (localDaemon.status === "loading" || !hostRegistryLoaded)
  ) {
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
      projectNamesByViewKey,
      isLoading,
      isInitialLoad,
      isRevalidating,
      refreshAll,
    }),
    [
      workspaceSortSupported,
      workspacePlacements,
      projects,
      projectNamesByViewKey,
      isLoading,
      isInitialLoad,
      isRevalidating,
      refreshAll,
    ],
  );
}
