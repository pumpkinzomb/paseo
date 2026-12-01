import { StartupSplashScreen } from "@/screens/startup-splash-screen";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { useHostRouteServerId } from "@/navigation/host-route-context";
import { OpenProjectScreen } from "@/screens/open-project-screen";

export default function HostIndexRoute() {
  const serverId = useHostRouteServerId();
  if (!serverId) return <StartupSplashScreen />;
  return (
    <HostRouteBootstrapBoundary>
      <OpenProjectScreen preferredHostId={serverId} />
    </HostRouteBootstrapBoundary>
  );
}
