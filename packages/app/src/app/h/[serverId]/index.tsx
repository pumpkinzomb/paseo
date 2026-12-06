import { Redirect } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { OpenProjectScreen } from "@/screens/open-project-screen";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { useHostRouteServerId } from "@/navigation/host-route-context";
import {
  shouldRestoreWorkspaceSelection,
  resolveWorkspaceSelectionStatus,
} from "@/navigation/host-runtime-bootstrap";
import { StartupSplashScreen } from "@/screens/startup-splash-screen";
import { useHasHydratedWorkspaces, useWorkspaceExists } from "@/stores/session-store-hooks";
import {
  useIsLastWorkspaceSelectionHydrated,
  useLastWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";

export default function HostIndexRoute() {
  const serverId = useHostRouteServerId();
  const workspaceSelection = useLastWorkspaceSelection();
  const isWorkspaceSelectionLoaded = useIsLastWorkspaceSelectionHydrated();
  const workspaceSelectionWorkspaceId =
    workspaceSelection?.serverId === serverId ? workspaceSelection.workspaceId : null;
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(serverId);
  const workspaceSelectionExists = useWorkspaceExists(serverId, workspaceSelectionWorkspaceId);

  if (!serverId || !isWorkspaceSelectionLoaded) {
    return <StartupSplashScreen />;
  }

  const workspaceSelectionStatus = resolveWorkspaceSelectionStatus({
    hasHydratedWorkspaces,
    workspaceExists: workspaceSelectionExists,
  });
  if (
    workspaceSelection?.serverId === serverId &&
    shouldRestoreWorkspaceSelection({ workspaceSelection, workspaceSelectionStatus })
  ) {
    return (
      <>
        <StartupSplashScreen />
        <Redirect href={buildHostWorkspaceRoute(serverId, workspaceSelection.workspaceId)} />
      </>
    );
  }
  return (
    <HostRouteBootstrapBoundary>
      <OpenProjectScreen preferredHostId={serverId} />
    </HostRouteBootstrapBoundary>
  );
}
