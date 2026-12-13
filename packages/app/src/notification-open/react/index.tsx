import { useEffect } from "react";
import { router, usePathname, useRootNavigationState, type Href } from "expo-router";
import { openPluginNotification } from "@/plugins/notification-open";
import {
  isNotificationStartupRoutePending,
  resolveWorkspaceSelectionStatus,
} from "@/navigation/host-runtime-bootstrap";
import { pluginRegistry } from "@/plugins/registry";
import { getHostRuntimeStore, useHostRegistryStatus } from "@/runtime/host-runtime";
import {
  navigateToWorkspace,
  useIsLastWorkspaceSelectionHydrated,
  useLastWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { useHasHydratedWorkspaces, useWorkspaceExists } from "@/stores/session-store-hooks";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { clearSettingsSidebarVisit } from "@/navigation/settings-presentation/session";
import { createNotificationOpenRouter } from "../model";
import { createNotificationOpenSource } from "../source";

let ready = false;
const waiters = new Set<() => void>();

function navigateFromNotification(route: string): void {
  if (!route.startsWith("/settings")) {
    clearSettingsSidebarVisit();
    if (router.canDismiss()) {
      router.dismissAll();
    }
    router.replace(route as Href);
    return;
  }
  router.navigate(route as Href);
}

const notificationRouter = createNotificationOpenRouter({
  source: createNotificationOpenSource(),
  openAgent: (target) => navigateToAgent({ ...target, pin: true }),
  openTerminal: ({ serverId, workspaceId, terminalId }) =>
    navigateToWorkspace({
      serverId,
      workspaceId,
      target: { kind: "terminal", terminalId },
    }),
  openPlugin: (target) =>
    openPluginNotification(target, {
      registry: pluginRegistry,
      openAgent: (agentTarget) => navigateToAgent({ ...agentTarget, pin: true }),
      openWorkspace: (workspaceTarget) => navigateToWorkspace(workspaceTarget),
      openRoute: navigateFromNotification,
      isHostRegistered: (targetServerId) =>
        getHostRuntimeStore()
          .getHosts()
          .some((host) => host.serverId === targetServerId),
      focusHost: (targetServerId) => useSidebarViewStore.getState().focusHost(targetServerId),
    }),
  openRoute: (route) => {
    if (!route.startsWith("/settings")) {
      clearSettingsSidebarVisit();
    }
    router.navigate(route as Href);
  },
  whenReadyToNavigate: () =>
    ready
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          waiters.add(resolve);
        }),
});

export function NotificationOpenRouter({ startupBlocked }: { startupBlocked: boolean }) {
  const root = useRootNavigationState();
  const pathname = usePathname();
  const registryStatus = useHostRegistryStatus();
  const selectionHydrated = useIsLastWorkspaceSelectionHydrated();
  const workspaceSelection = useLastWorkspaceSelection();
  const selectedHostId = workspaceSelection?.serverId ?? null;
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(selectedHostId);
  const workspaceExists = useWorkspaceExists(
    selectedHostId,
    workspaceSelection?.workspaceId ?? null,
  );
  const atStartupIndex = isNotificationStartupRoutePending({
    pathname,
    workspaceSelection,
    workspaceSelectionStatus: resolveWorkspaceSelectionStatus({
      hasHydratedWorkspaces,
      workspaceExists,
    }),
  });
  const canNavigate = Boolean(
    root?.key &&
    registryStatus === "ready" &&
    selectionHydrated &&
    !startupBlocked &&
    !atStartupIndex,
  );
  useEffect(() => {
    ready = canNavigate;
    if (ready) {
      for (const resolve of waiters) resolve();
      waiters.clear();
    }
    return () => {
      ready = false;
    };
  }, [canNavigate]);
  useEffect(() => notificationRouter.start(), []);
  return null;
}
