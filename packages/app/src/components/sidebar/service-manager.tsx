import { useMemo, useCallback, useState, useRef, useEffect, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { useHostBadges } from "@/hosts/use-host-badges";
import {
  useSidebarWorkspacesList,
  type SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import { useSidebarWorkspaceEntries } from "@/hooks/use-sidebar-workspace-entries";
import {
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { useWorkspaceScriptActions } from "@/screens/workspace/scripts/use-workspace-script-actions";
import { resolveWorkspaceScriptLink } from "@/utils/workspace-script-links";
import { openServiceUrl } from "@/utils/open-service-url";
import { useServiceManager, ServiceContext, type ServiceScope } from "./service-context";
import { serviceRows } from "./workspace-meta-row/service-summary";

interface Request {
  workspaceKey: string;
  name: string;
  terminalId: string;
  restart: boolean;
}
export function ServiceProvider({ children }: { children: ReactNode }) {
  const [scope, open] = useState<ServiceScope | undefined>();
  const close = useCallback(() => open(undefined), []);
  const [requests, setRequests] = useState<Request[]>([]);
  const done = useCallback(
    (request: Request) => setRequests((prev) => prev.filter((item) => item !== request)),
    [],
  );
  const run = useCallback(
    (request: Request) =>
      setRequests((prev) =>
        prev.some((item) => item.workspaceKey === request.workspaceKey) ? prev : [...prev, request],
      ),
    [],
  );
  return (
    <ServiceContext.Provider value={open}>
      {children}
      {scope !== undefined || requests.length ? (
        <Manager scope={scope} close={close} requests={requests} done={done} run={run} />
      ) : null}
    </ServiceContext.Provider>
  );
}

// Keep the action alive outside the sheet while the daemon tears down the old terminal.
function Operation({
  workspace,
  request,
  done,
}: {
  workspace: SidebarWorkspaceEntry;
  request: Request;
  done: (r: Request) => void;
}) {
  const { serverId, workspaceId, scripts } = workspace;
  const client = useHostRuntimeClient(serverId);
  const actions = useWorkspaceScriptActions({ client, serverId, workspaceId, scripts });
  const started = useRef(false);
  const current = scripts.find((s) => s.scriptName === request.name);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (
      !client ||
      !current ||
      current.lifecycle !== "running" ||
      current.terminalId !== request.terminalId
    ) {
      done(request);
      return;
    }
    if (request.restart) actions.restart(request.name);
    else actions.stop(request.name);
  }, [client, actions, current, request, done]);
  useEffect(() => {
    if (
      !current ||
      current.terminalId !== request.terminalId ||
      current.lifecycle !== "running" ||
      actions.stopFailed
    )
      done(request);
  }, [current, actions.stopFailed, request, done]);
  useEffect(() => {
    const id = setTimeout(() => done(request), 30000);
    return () => clearTimeout(id);
  }, [request, done]);
  return null;
}

function Manager({
  scope,
  close,
  requests,
  done,
  run,
}: {
  scope: ServiceScope | undefined;
  close: () => void;
  requests: Request[];
  done: (r: Request) => void;
  run: (r: Request) => void;
}) {
  const { t } = useTranslation();
  const { workspacePlacements, isInitialLoad } = useSidebarWorkspacesList();
  const entries = useSidebarWorkspaceEntries(workspacePlacements);
  const badges = useHostBadges({ enabled: true });
  const open = useServiceManager();
  const showAll = useCallback(() => open(null), [open]);
  const rows = scope === undefined ? [] : serviceRows(entries.values(), scope);
  const header = useMemo(
    () => ({ title: t("workspace.status.runningServices") + " · " + rows.length }),
    [t, rows.length],
  );
  useEffect(() => {
    for (const r of requests) if (!entries.has(r.workspaceKey)) done(r);
  }, [entries, requests, done]);
  return (
    <>
      {requests.map((r) => {
        const workspace = entries.get(r.workspaceKey);
        return workspace ? (
          <Operation
            key={JSON.stringify([r.workspaceKey, r.terminalId])}
            workspace={workspace}
            request={r}
            done={done}
          />
        ) : null;
      })}
      {scope !== undefined ? (
        <AdaptiveModalSheet visible onClose={close} desktopMaxWidth={510} header={header}>
          <View style={styles.list}>
            {scope !== null ? (
              <Button size="sm" variant="outline" onPress={showAll}>
                {t("workspace.status.allServiceWorkspaces")}
              </Button>
            ) : null}
            {rows.length === 0 && !isInitialLoad ? (
              <Text style={styles.hint}>{t("workspace.status.noRunningServices")}</Text>
            ) : null}
            {rows.map(({ workspace, script }) => (
              <Row
                key={JSON.stringify([workspace.workspaceKey, script.scriptName])}
                host={badges.get(workspace.serverId)?.label ?? workspace.serverId}
                workspace={workspace}
                script={script}
                busy={requests.some((r) => r.workspaceKey === workspace.workspaceKey)}
                run={run}
              />
            ))}
          </View>
        </AdaptiveModalSheet>
      ) : null}
    </>
  );
}
function Row({
  workspace,
  script,
  busy,
  host,
  run,
}: {
  workspace: SidebarWorkspaceEntry;
  script: SidebarWorkspaceEntry["scripts"][number];
  busy: boolean;
  host: string;
  run: (r: Request) => void;
}) {
  const { t } = useTranslation();
  const { serverId, workspaceKey } = workspace;
  const connected = useHostRuntimeIsConnected(serverId);
  const local = useLocalDaemonServerId() === serverId;
  const activeConnection = useHostRuntimeSnapshot(serverId)?.activeConnection ?? null;
  const link = resolveWorkspaceScriptLink({ script, activeConnection });
  const url = link?.url;
  const canOpen = connected && url && (local || !url.startsWith("http://localhost:"));
  const name = script.scriptName;
  const unhealthy = script.health === "unhealthy";
  const act = useCallback(
    (restart: boolean) => {
      if (script.terminalId) run({ workspaceKey, name, terminalId: script.terminalId, restart });
    },
    [script.terminalId, run, workspaceKey, name],
  );
  const restart = useCallback(() => act(true), [act]);
  const stop = useCallback(() => act(false), [act]);
  const launch = useCallback(() => {
    if (canOpen && url) void openServiceUrl(url, { serverId });
  }, [canOpen, url, serverId]);
  return (
    <View style={styles.card}>
      <View style={styles.line}>
        <Text style={unhealthy ? styles.error : styles.ok}>●</Text>
        <Text selectable style={styles.name}>
          {name}
        </Text>
        <Text style={styles.hint}>{script.port ? ":" + script.port : null}</Text>
      </View>
      <Text style={styles.hint} selectable>
        {[host, workspace.projectName, workspace.name].filter(Boolean).join(" · ")}
      </Text>
      <View style={styles.line}>
        <Button size="sm" variant="outline" disabled={!canOpen} onPress={launch}>
          {t("workspace.scripts.actions.openService")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy || !connected || !script.terminalId}
          onPress={restart}
        >
          {t("workspace.scripts.actions.restart")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy || !connected || !script.terminalId}
          onPress={stop}
        >
          {t("workspace.scripts.actions.stop")}
        </Button>
      </View>
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  list: { padding: theme.spacing[3], gap: theme.spacing[2] },
  card: {
    backgroundColor: theme.colors.surface1,
    padding: theme.spacing[3],
    gap: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  line: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2], flexWrap: "wrap" },
  name: {
    fontSize: theme.fontSize.base,
    fontWeight: "600",
    color: theme.colors.foreground,
    flexShrink: 1,
  },
  hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  ok: { color: theme.colors.statusSuccess, fontSize: 10 },
  error: { color: theme.colors.statusDanger, fontSize: 10 },
}));
