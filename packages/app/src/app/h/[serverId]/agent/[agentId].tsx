import { retiredTaskTarget, retiredTaskReturnRoute } from "@/components/sidebar/task-lifecycle";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useLocalSearchParams, useRouter, type Href } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { useFetchQuery } from "@/data/query";
import { resolveAgentRoute, type AgentRouteLookup } from "@/navigation/agent-route-resolution";
import { AgentRouteResolutionView } from "@/navigation/agent-route-resolution-view";
import { useHasHydratedWorkspaces } from "@/stores/session-store-hooks";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import { useWorkspaceLayoutStoreHydrated } from "@/stores/workspace-layout-store";
import { useSessionStore } from "@/stores/session-store";
import { getHostRuntimeStore, useHostRuntimeSnapshot, useHosts } from "@/runtime/host-runtime";
import { buildHostRootRoute, buildSettingsHostRoute } from "@/utils/host-routes";
import { toErrorMessage } from "@/utils/error-messages";
import { navigateToAgent } from "@/utils/navigate-to-agent";

export default function HostAgentReadyRoute() {
  return (
    <HostRouteBootstrapBoundary>
      <HostAgentReadyRouteContent />
    </HostRouteBootstrapBoundary>
  );
}

function HostAgentReadyRouteContent() {
  const params = useLocalSearchParams<{
    serverId: string;
    agentId?: string;
    workspaceId?: string;
    open?: string;
  }>();
  const serverId = params.serverId;
  useDirectoryDemand(serverId);
  const hydrated = useHasHydratedWorkspaces(serverId);
  const router = useRouter();
  const proof = useSessionStore((state) =>
    retiredTaskTarget(state.sessions[serverId], serverId, { agentId: params.agentId }),
  );
  const gateRuntime = useHostRuntimeSnapshot(serverId);
  const gateHostName = useHosts().find((host) => host.serverId === serverId)?.label ?? serverId;
  const redirect = proof
    ? retiredTaskReturnRoute(useSessionStore.getState().sessions[serverId], serverId, proof)
    : null;
  useEffect(() => {
    if (redirect) router.replace(redirect);
  }, [redirect, router]);
  const directoryRead = useFetchQuery({
    queryKey: [
      "task-route-directory",
      serverId,
      gateRuntime?.clientGeneration ?? 0,
      gateRuntime?.connectionEpoch ?? 0,
    ],
    enabled: !hydrated && !proof && gateRuntime?.connectionStatus === "online",
    queryFn: async () => {
      await getHostRuntimeStore().refreshDirectories(serverId);
      return true;
    },
    retry: false,
    staleTimeMs: 30_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    dataShape: "value",
  });
  const gateResolution = useMemo<
    Parameters<typeof AgentRouteResolutionView>[0]["resolution"]
  >(() => {
    const error = directoryRead.error ?? gateRuntime?.agentDirectoryError;
    if (error) return { kind: "lookupError", error: toErrorMessage(error) };
    if (gateRuntime?.connectionStatus === "online") return { kind: "fetchingAgent" };
    return {
      kind: "waitingForHost",
      connectionStatus: gateRuntime?.connectionStatus ?? "connecting",
    };
  }, [directoryRead.error, gateRuntime?.agentDirectoryError, gateRuntime?.connectionStatus]);
  const refreshDirectory = directoryRead.refetch;
  const retryDirectory = useCallback(() => {
    const runtime = getHostRuntimeStore();
    void (async () => {
      if (runtime.getSnapshot(serverId)?.connectionStatus !== "online")
        await runtime.runProbeCycleNow(serverId);
      if (runtime.getSnapshot(serverId)?.connectionStatus === "online") await refreshDirectory();
    })().catch(() => undefined);
  }, [serverId, refreshDirectory]);
  const manageDirectoryHost = useCallback(
    () => router.push(buildSettingsHostRoute(serverId)),
    [router, serverId],
  );
  const leaveDirectory = useCallback(
    () => router.replace(buildHostRootRoute(serverId)),
    [router, serverId],
  );
  if (proof) return null;
  if (!hydrated)
    return (
      <AgentRouteResolutionView
        resolution={gateResolution}
        hostName={gateHostName}
        lastHostError={gateRuntime?.lastError ?? null}
        onRetry={retryDirectory}
        onManageHost={manageDirectoryHost}
        onBack={leaveDirectory}
      />
    );
  return <ActiveHostAgentReadyRouteContent />;
}

function ActiveHostAgentReadyRouteContent() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    serverId?: string;
    agentId?: string;
  }>();
  const handledNavigationRef = useRef<string | null>(null);
  const serverId = typeof params.serverId === "string" ? params.serverId : "";
  const agentId = typeof params.agentId === "string" ? params.agentId : "";
  const hosts = useHosts();
  const runtimeSnapshot = useHostRuntimeSnapshot(serverId);
  const client = runtimeSnapshot?.client ?? null;
  const connectionStatus = runtimeSnapshot?.connectionStatus ?? "connecting";
  const hostName = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  const agentWorkspaceId = useSessionStore((state) => {
    if (!serverId || !agentId) {
      return null;
    }
    return state.sessions[serverId]?.agents?.get(agentId)?.workspaceId ?? null;
  });
  useEffect(() => {
    if (!serverId || !agentId || agentWorkspaceId) return;
    void getHostRuntimeStore()
      .prepareAgentRoute(serverId, agentId)
      .catch(() => undefined);
  }, [agentId, agentWorkspaceId, serverId]);
  const shouldLookupAgent = Boolean(
    serverId && agentId && client && connectionStatus === "online" && !agentWorkspaceId,
  );
  const lookupQuery = useFetchQuery({
    queryKey: ["agentRouteResolution", serverId, agentId, runtimeSnapshot?.clientGeneration ?? 0],
    queryFn: async () => {
      if (!client) {
        throw new Error("Target host client is unavailable");
      }
      const result = await client.fetchAgent({ agentId });
      return result?.agent?.workspaceId ?? null;
    },
    enabled: shouldLookupAgent,
    retry: false,
    dataShape: "value",
    staleTimeMs: 0,
  });
  const lookup = useMemo<AgentRouteLookup>(() => {
    if (!shouldLookupAgent) {
      return { kind: "idle" };
    }
    if (lookupQuery.isFetching) {
      return { kind: "fetching" };
    }
    if (lookupQuery.isError) {
      return { kind: "failed", error: toErrorMessage(lookupQuery.error) };
    }
    if (lookupQuery.isSuccess) {
      return { kind: "found", workspaceId: lookupQuery.data };
    }
    return { kind: "fetching" };
  }, [
    lookupQuery.data,
    lookupQuery.error,
    lookupQuery.isError,
    lookupQuery.isFetching,
    lookupQuery.isSuccess,
    shouldLookupAgent,
  ]);
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(serverId);
  const hasHydratedLayout = useWorkspaceLayoutStoreHydrated();
  useDirectoryDemand(serverId);
  const resolution = resolveAgentRoute({
    hasHydratedWorkspaces,
    hasHydratedLayout,
    serverId,
    agentId,
    cachedWorkspaceId: agentWorkspaceId,
    connectionStatus,
    lookup,
  });

  useEffect(() => {
    let navigationKey: string | null = null;
    if (resolution.kind === "invalid") {
      navigationKey = "invalid";
    } else if (resolution.kind === "resolved") {
      navigationKey = `workspace:${resolution.workspaceId}`;
    } else if (resolution.kind === "notFound") {
      navigationKey = "not-found";
    }
    if (!navigationKey || handledNavigationRef.current === navigationKey) {
      return;
    }
    handledNavigationRef.current = navigationKey;

    if (resolution.kind === "resolved") {
      navigateToAgent({ serverId, agentId, workspaceId: resolution.workspaceId, pin: true });
      return;
    }
    router.replace(resolution.kind === "invalid" ? ("/" as Href) : buildHostRootRoute(serverId));
  }, [agentId, resolution, router, serverId]);

  const handleRetry = useCallback(() => {
    if (resolution.kind === "lookupError") {
      void lookupQuery.refetch();
      return;
    }
    if (serverId) {
      void getHostRuntimeStore().runProbeCycleNow(serverId);
    }
  }, [lookupQuery, resolution.kind, serverId]);
  const handleManageHost = useCallback(() => {
    if (serverId) {
      router.push(buildSettingsHostRoute(serverId));
    }
  }, [router, serverId]);
  const handleBack = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
      return;
    }
    router.replace(serverId ? buildHostRootRoute(serverId) : ("/" as Href));
  }, [router, serverId]);

  if (
    resolution.kind === "waitingForHost" ||
    resolution.kind === "fetchingAgent" ||
    resolution.kind === "lookupError"
  ) {
    // Agent URLs intentionally omit workspaceId. Keep this route mounted while the target host
    // reconnects, then resolve the workspace from the authoritative agent record.
    return (
      <AgentRouteResolutionView
        resolution={resolution}
        hostName={hostName}
        lastHostError={runtimeSnapshot?.lastError ?? null}
        onRetry={handleRetry}
        onManageHost={handleManageHost}
        onBack={handleBack}
      />
    );
  }

  return null;
}
