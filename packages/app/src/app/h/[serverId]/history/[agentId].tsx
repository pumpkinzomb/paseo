import { useFetchQuery } from "@/data/query";
import { toErrorMessage } from "@/utils/error-messages";
import { useHostRuntimeSnapshot, useHosts, getHostRuntimeStore } from "@/runtime/host-runtime";
import { AgentRouteResolutionView } from "@/navigation/agent-route-resolution-view";
import { buildSettingsHostRoute } from "@/utils/host-routes";
import { useSessionStore } from "@/stores/session-store";
import { useHasHydratedWorkspaces } from "@/stores/session-store-hooks";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import { retiredTaskTarget, retiredTaskReturnRoute } from "@/components/sidebar/task-lifecycle";
import { useCallback, useEffect, useMemo } from "react";
import { useLocalSearchParams, useRouter } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { ArchivedSubSessionHistory } from "@/components/sidebar/archived-sub-session-dialog";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { buildHostRootRoute } from "@/utils/host-routes";

/** A normal host route keeps app chrome/sidebar mounted; no disposed project lookup. */
export default function ArchivedSubSessionHistoryRoute() {
  const params = useLocalSearchParams<{
    serverId: string;
    agentId: string;
    workspaceId?: string;
    parentWorkspaceId?: string;
    name?: string;
  }>();
  const router = useRouter();
  useDirectoryDemand(params.serverId);
  const hydrated = useHasHydratedWorkspaces(params.serverId);
  const proof = useSessionStore((state) =>
    retiredTaskTarget(state.sessions[params.serverId], params.serverId, {
      agentId: params.agentId,
      workspaceId: params.workspaceId,
    }),
  );
  const gateRuntime = useHostRuntimeSnapshot(params.serverId);
  const gateHostName =
    useHosts().find((host) => host.serverId === params.serverId)?.label ?? params.serverId;
  const redirect = proof
    ? retiredTaskReturnRoute(
        useSessionStore.getState().sessions[params.serverId],
        params.serverId,
        proof,
      )
    : null;
  useEffect(() => {
    if (redirect) router.replace(redirect);
  }, [redirect, router]);
  const close = useCallback(() => {
    if (params.parentWorkspaceId) {
      navigateToWorkspace({
        serverId: params.serverId,
        workspaceId: params.parentWorkspaceId,
      });
    } else if (router.canGoBack()) router.back();
    else router.replace(buildHostRootRoute(params.serverId));
  }, [params.parentWorkspaceId, params.serverId, router]);
  const directoryRead = useFetchQuery({
    queryKey: [
      "task-route-directory",
      params.serverId,
      gateRuntime?.clientGeneration ?? 0,
      gateRuntime?.connectionEpoch ?? 0,
    ],
    enabled: !hydrated && !proof && gateRuntime?.connectionStatus === "online",
    queryFn: async () => {
      await getHostRuntimeStore().refreshDirectories(params.serverId);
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
      if (runtime.getSnapshot(params.serverId)?.connectionStatus !== "online")
        await runtime.runProbeCycleNow(params.serverId);
      if (runtime.getSnapshot(params.serverId)?.connectionStatus === "online")
        await refreshDirectory();
    })().catch(() => undefined);
  }, [params.serverId, refreshDirectory]);
  const manageDirectoryHost = useCallback(
    () => router.push(buildSettingsHostRoute(params.serverId)),
    [router, params.serverId],
  );
  const leaveDirectory = useCallback(
    () => router.replace(buildHostRootRoute(params.serverId)),
    [router, params.serverId],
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
  return (
    <HostRouteBootstrapBoundary>
      <ArchivedSubSessionHistory
        serverId={params.serverId}
        workspaceId={params.workspaceId ?? ""}
        agentId={params.agentId}
        name={params.name ?? params.agentId}
        onClose={close}
      />
    </HostRouteBootstrapBoundary>
  );
}
