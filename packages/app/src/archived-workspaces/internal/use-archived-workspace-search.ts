import { useMemo } from "react";
import { useShallow } from "zustand/shallow";
import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";
import { type AgentHistoryHostError, type AgentHistoryResult, useAgentHistory } from "@/hooks/use-agent-history";
import { useDebouncedSearchQuery } from "@/hooks/use-debounced-value";
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { groupArchivedWorkspaces, type ActiveWorkspaceIdsByServer } from "./history";
import { latestArchiveFirst, mergeHostArchives, type ArchivedWorkspace } from "./hosts";
import { useArchiveHosts, useArchiveListingServerIds } from "./live-hosts";
import {
  type ArchiveSearchHost,
  useArchivedWorkspaces,
  useHostArchives,
  useStillArchived,
} from "./use-archived-workspaces";

const SEARCH_DEBOUNCE_MS = 200;
/** The most a host sends in one reply. */
export const ARCHIVED_WORKSPACES_LIST_LIMIT = 200;
const NO_WORKSPACES: Record<string, ReadonlyMap<string, WorkspaceDescriptor>> = {};
const NO_ARCHIVED_WORKSPACES: ArchivedWorkspace[] = [];
const NO_HOSTS: ArchiveSearchHost[] = [];
const NO_AGENTS: readonly AggregatedAgent[] = [];
const NO_HISTORY_ERRORS: readonly AgentHistoryHostError[] = [];

export interface ArchivedWorkspaceSearchSources {
  connectedHosts: readonly ArchiveSearchHost[];
  historyServerIds?: string[];
  history?: Pick<AgentHistoryResult, "agents" | "isLoading" | "isPreviousResults">;
}

export interface ArchivedWorkspaceSearch {
  /** Warm recent slice from connected hosts, ready synchronously once cached. */
  warmWorkspaces: ArchivedWorkspace[];
  /** Latest archive first. Empty without a debounced query. */
  workspaces: ArchivedWorkspace[];
  /**
   * The host matched `workspaces` for the current query. Its search forgives typos, so its
   * matches can include rows the caller cannot match itself. False while the previous query's
   * results stand in for the next one; those rows must still match the query on their own.
   */
  matchedByHost: boolean;
  /** Still searching on a host for the current query, debounce included. */
  pending: boolean;
  /** Why a host did not answer. Its workspaces are missing from the results. */
  error: string | null;
  agents: readonly AggregatedAgent[];
  agentsMatchedByHost: boolean;
  agentsPending: boolean;
  historyError: boolean;
  hostErrors: readonly AgentHistoryHostError[];
  loadMore: (() => void) | undefined;
}

function useActiveWorkspaceIds(enabled: boolean): ActiveWorkspaceIdsByServer {
  // Each host's workspace map is replaced only when its workspaces change, so this does not
  // re-render on agent activity.
  const workspacesByServer = useSessionStore(
    useShallow((state) =>
      enabled
        ? Object.fromEntries(
            Object.entries(state.sessions).map(([serverId, session]) => [
              serverId,
              session.workspaces,
            ]),
          )
        : NO_WORKSPACES,
    ),
  );
  return useMemo(
    () =>
      new Map(
        Object.entries(workspacesByServer).map(([serverId, workspaces]) => [
          serverId,
          new Set(workspaces.keys()),
        ]),
      ),
    [workspacesByServer],
  );
}

// COMPAT(workspaceArchiveList): added in v0.21.0, remove after 2027-06-07.
interface ArchiveSearchOptions {
  enabled: boolean;
  sources?: ArchivedWorkspaceSearchSources;
  /** The Archive tab needs fleet agent history, even without a search query. */
  browseArchive?: boolean;
  /** A separate Archive tab listing already owns the authoritative workspace RPC. */
  authoritativeListing?: boolean;
}

function useArchivedWorkspacesFromHistory(
  query: string,
  options: ArchiveSearchOptions,
) {
  const trimmed = query.trim();
  const search = useDebouncedSearchQuery(trimmed, SEARCH_DEBOUNCE_MS);
  const hosts = useHosts();
  const listing = useArchiveListingServerIds();
  const runtimeServerIds = useMemo(
    () => hosts.map((host) => host.serverId).filter((id) => !listing.includes(id)),
    [hosts, listing],
  );
  const allHosts = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const fallbackServerIds = options.sources?.historyServerIds ?? runtimeServerIds;
  const browsing = options.browseArchive === true;
  const serverIds = browsing ? (options.sources?.historyServerIds ?? allHosts) : fallbackServerIds;
  const hasHosts = serverIds.length > 0;
  const enabled = options.enabled && (browsing || trimmed.length > 0) && hasHosts;
  const canInfer = enabled && fallbackServerIds.length > 0;
  const activeIds = useActiveWorkspaceIds(canInfer);
  const runtimeHistory = useAgentHistory({
    serverIds,
    search,
    enabled: !options.sources?.history && enabled && (browsing || search.length > 0),
    searchableHostsOnly: !browsing,
    keepPreviousResults: true,
  });
  const history = options.sources?.history ?? runtimeHistory;
  const workspaces = useMemo(
    () =>
      canInfer
        ? groupArchivedWorkspaces({
            agents: browsing
              ? history.agents.filter((agent) => fallbackServerIds.includes(agent.serverId))
              : history.agents,
            activeIds,
          })
        : NO_ARCHIVED_WORKSPACES,
    [activeIds, browsing, canInfer, fallbackServerIds, history.agents],
  );
  const pending = enabled && (search !== trimmed || history.isLoading || history.isPreviousResults);
  const matchedByHost =
    !pending && (trimmed.length === 0 || options.sources?.history != null || runtimeHistory.isSearchSupported);
  return {
    workspaces,
    matchedByHost,
    pending,
    hasHosts,
    agents: browsing && enabled ? history.agents : NO_AGENTS,
    hostErrors: browsing && enabled && !options.sources?.history ? runtimeHistory.hostErrors : NO_HISTORY_ERRORS,
    historyError: browsing && enabled && !options.sources?.history && runtimeHistory.isError,
    loadMore:
      browsing && enabled && !pending && !options.sources?.history && runtimeHistory.hasMore
        ? runtimeHistory.loadMore
        : undefined,
  };
}

/**
 * Archived workspaces whose name, project, branch, or agent titles match `query`, searched on
 * every host. Warms a recent-200 slice per connected host for instant near-band hits, then
 * searches the full archive on the host after debounce without flashing empty across queries.
 */
export function useArchivedWorkspaceSearch(
  query: string,
  options: ArchiveSearchOptions,
): ArchivedWorkspaceSearch {
  const typed = query.trim();
  const debouncedQuery = useDebouncedSearchQuery(typed, SEARCH_DEBOUNCE_MS);
  const runtimeConnected = useArchiveHosts();
  const connected = options.sources?.connectedHosts ?? runtimeConnected;
  const warm = useArchivedWorkspaces({
    limit: ARCHIVED_WORKSPACES_LIST_LIMIT,
    includeBackground: true,
    enabled: options.enabled && (!options.authoritativeListing || typed.length > 0),
    hosts: connected,
  });

  // Never fire a remote search RPC until the query has settled past debounce and is non-empty.
  const searchEnabled =
    options.enabled && !options.authoritativeListing && typed.length > 0 && debouncedQuery.length > 0;
  const remote = useHostArchives(
    searchEnabled ? connected : NO_HOSTS,
    {
      limit: ARCHIVED_WORKSPACES_LIST_LIMIT,
      ...(debouncedQuery ? { query: debouncedQuery } : {}),
      includeBackground: true,
    },
    { retainPerHost: true },
  );
  const mergedRemote = useMemo(
    () =>
      searchEnabled
        ? mergeHostArchives({ hosts: remote.archives, limit: ARCHIVED_WORKSPACES_LIST_LIMIT })
        : { workspaces: NO_ARCHIVED_WORKSPACES, hasMore: false },
    [remote.archives, searchEnabled],
  );
  const listedWorkspaces = useStillArchived(mergedRemote.workspaces);

  const inferred = useArchivedWorkspacesFromHistory(query, options);
  const hasSearchableHosts = connected.length > 0 || inferred.hasHosts;
  const workspaces = useMemo(() => {
    if (!options.enabled || (!options.browseArchive && typed.length === 0)) return NO_ARCHIVED_WORKSPACES;
    return [...listedWorkspaces, ...inferred.workspaces].sort(latestArchiveFirst);
  }, [inferred.workspaces, listedWorkspaces, options.browseArchive, options.enabled, typed.length]);

  const listingPending =
    !options.authoritativeListing && connected.length > 0 && (typed !== debouncedQuery || remote.pending);
  const pending =
    options.enabled &&
    typed.length > 0 &&
    hasSearchableHosts &&
    (listingPending || inferred.pending);
  const matchedByHost =
    searchEnabled && typed === debouncedQuery && !remote.pending && !inferred.pending &&
    (inferred.workspaces.length === 0 || inferred.matchedByHost);

  return {
    warmWorkspaces: options.enabled ? warm.workspaces : NO_ARCHIVED_WORKSPACES,
    workspaces,
    matchedByHost,
    pending,
    error: remote.error,
    agents: inferred.agents,
    agentsMatchedByHost: inferred.matchedByHost,
    agentsPending: inferred.pending,
    hostErrors: inferred.hostErrors,
    historyError: inferred.historyError,
    loadMore: inferred.loadMore,
  };
}
