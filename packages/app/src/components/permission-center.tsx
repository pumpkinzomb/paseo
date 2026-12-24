import { useCallback, useMemo, useEffect, lazy, Suspense, useState } from "react";
import { Text, View } from "react-native";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import { AdaptiveModalSheet, SheetHeaderIconButton } from "@/components/adaptive-modal-sheet";
import { useHosts, useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { Button } from "@/components/ui/button";
import type { PermissionCenter } from "@getpaseo/protocol/messages";
const Card = lazy(async () => ({
  default: (await import("@/agent-stream/view")).PermissionRequestCard,
}));
const points = ["85%"];

export function PermissionCenterSheet({ close }: { close: () => void }) {
  const { t } = useTranslation();
  const hosts = useHosts();
  const [version, refresh] = useState(0);
  const update = useCallback(() => refresh((v) => v + 1), []);
  const header = useMemo(
    () => ({
      title: t("permissionCenter.title"),
      actions: (
        <SheetHeaderIconButton
          icon={RotateCw}
          label={t("settings.diagnostics.app.refreshAccessibility")}
          onPress={update}
        />
      ),
    }),
    [t, update],
  );
  return (
    <AdaptiveModalSheet visible onClose={close} snapPoints={points} header={header}>
      <View style={styles.list}>
        <Text style={styles.muted}>{t("permissionCenter.hint")}</Text>
        {!hosts.length && <Text style={styles.muted}>{t("permissionCenter.offline")}</Text>}
        {hosts.map((host) => (
          <Host
            key={host.serverId}
            serverId={host.serverId}
            name={host.label}
            version={version}
            close={close}
          />
        ))}
      </View>
    </AdaptiveModalSheet>
  );
}

function Host({
  serverId,
  name,
  version,
  close,
}: {
  serverId: string;
  name: string;
  version: number;
  close: () => void;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const online = useHostRuntimeIsConnected(serverId);
  const requests = useSessionStore((s) => s.sessions[serverId]?.pendingPermissions);
  const agents = useSessionStore((s) => s.sessions[serverId]?.agents);
  const [expanded, expand] = useState(false);
  const liveIds = JSON.stringify(
    Array.from(requests?.values() ?? [], (p) => [p.agentId, p.request.id]),
  );
  const [result, setResult] = useState<{
    report?: PermissionCenter;
    full?: boolean;
    failed?: boolean;
  }>();
  const [revision, bump] = useState(0);
  const resolved = useCallback(() => bump((v) => v + 1), []);
  const toggle = useCallback(() => expand((v) => !v), []);
  const loading = useMemo(
    () => <Text style={styles.muted}>{t("permissionCenter.loading")}</Text>,
    [t],
  );
  useEffect(() => {
    setResult(undefined);
    if (!online || !client) return;
    let active = true;
    void Promise.all([
      client.collectDiagnostics(undefined, "permissions"),
      client.getDaemonConfig().catch(() => null),
    ])
      .then(([reply, config]) => {
        if (active)
          setResult({
            report: reply.permissions,
            full: config ? config.config.codexManagerFullAccess === true : undefined,
          });
        return null;
      })
      .catch(() => {
        if (active) setResult({ failed: true });
      });
    return () => {
      active = false;
    };
  }, [client, online, version, liveIds, revision]);
  const report = result?.report;
  const open =
    (row: PermissionCenter["pending"][number] | PermissionCenter["history"][number]) => () => {
      close();
      navigateToAgent({
        serverId,
        agentId: row.agentId,
        workspaceId: row.workspaceId,
        retainUntilClosed: true,
      });
    };
  const source = (row: PermissionCenter["history"][number] | PermissionCenter["pending"][number]) =>
    [row.provider, agents?.get(row.agentId)?.title || row.agentId.slice(0, 8), row.tool].join(
      " · ",
    );
  let status: "offline" | "failed" | "loading" | "upgrade" | null = null;
  if (!online || !client) status = "offline";
  else if (!result) status = "loading";
  else if (result.failed) status = "failed";
  else if (!report) status = "upgrade";
  return (
    <View style={styles.host}>
      <Text style={styles.heading}>{name}</Text>
      {status || !report ? (
        <Text style={styles.muted}>{t(`permissionCenter.${status ?? "failed"}`)}</Text>
      ) : (
        <>
          {result?.full !== undefined && (
            <Text style={styles.muted}>
              {t(result.full ? "permissionCenter.full" : "permissionCenter.limited")}
            </Text>
          )}
          <Text style={styles.heading}>
            {t("permissionCenter.pending")} · {report.pending.length}
          </Text>
          {report.pending.map((row) => {
            const go = open(row);
            const current = Array.from(requests?.values() ?? []).find(
              (p) => p.agentId === row.agentId && p.request.id === row.requestId,
            );
            return (
              <View key={JSON.stringify([row.agentId, row.requestId])} style={styles.row}>
                <PressHighlight accessibilityRole="button" onPress={go}>
                  <Text style={styles.text}>{source(row)} ↗</Text>
                </PressHighlight>
                {client && current && current.request.kind === "tool" && (
                  <Suspense fallback={loading}>
                    <Card permission={current} client={client} onResolved={resolved} />
                  </Suspense>
                )}
              </View>
            );
          })}
          {report.unavailable ? (
            <Text style={styles.muted}>{t("permissionCenter.failed")}</Text>
          ) : (
            <>
              <Text style={styles.heading}>
                {t("permissionCenter.history")} ·{" "}
                {report.history.reduce((sum, x) => sum + x.count, 0)}
              </Text>
              <Text style={styles.muted}>
                {t("permissionCenter.coverage", { total: report.scanned, skipped: report.skipped })}
              </Text>
              {report.history.slice(0, expanded ? undefined : 5).map((row) => {
                const go = open(row);
                return (
                  <PressHighlight
                    accessibilityRole="button"
                    key={JSON.stringify([row.agentId, row.tool, row.kind, row.provider])}
                    style={styles.row}
                    onPress={go}
                  >
                    <Text style={styles.text}>
                      {t(`permissionCenter.${row.kind}`)} × {row.count}　↗
                    </Text>
                    <Text style={styles.muted}>{source(row)}</Text>
                    <Text style={styles.muted}>{new Date(row.last).toLocaleString()}</Text>
                  </PressHighlight>
                );
              })}
              {report.history.length > 5 && (
                <Button variant="secondary" onPress={toggle}>
                  {t(expanded ? "permissionCenter.less" : "permissionCenter.more")}
                </Button>
              )}
            </>
          )}
        </>
      )}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  list: { gap: theme.spacing[4], padding: theme.spacing[4] },
  host: { gap: theme.spacing[2] },
  row: {
    gap: theme.spacing[1],
    paddingVertical: theme.spacing[2],
    borderTopWidth: 1,
    borderColor: theme.colors.border,
  },
  heading: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
    fontWeight: "600",
    marginTop: theme.spacing[2],
  },
  text: { fontSize: theme.fontSize.base, color: theme.colors.foreground },
  muted: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));
