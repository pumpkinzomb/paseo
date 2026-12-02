import type { DaemonHostMetrics } from "@getpaseo/protocol/messages";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppState, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { settingsStyles } from "@/styles/settings";

const REFRESH_MS = 10_000;
const lastSamples = new Map<string, DaemonHostMetrics>();

function remember(serverId: string, metrics: DaemonHostMetrics) {
  lastSamples.delete(serverId);
  lastSamples.set(serverId, metrics);
  if (lastSamples.size > 32) {
    const oldest = lastSamples.keys().next().value;
    if (oldest !== undefined) lastSamples.delete(oldest);
  }
}

function useAppActive() {
  const [active, setActive] = useState(AppState.currentState !== "background");
  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) => setActive(state === "active"));
    return () => listener.remove();
  }, []);
  return active;
}

function useHostMetrics(serverId: string) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "hostMetrics");
  const active = useAppActive();
  const canPoll = Boolean(client && connected && supported && active);
  const [sample, setSample] = useState<DaemonHostMetrics | null>(
    () => lastSamples.get(serverId) ?? null,
  );
  const [source, setSource] = useState<typeof client>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setSource(null);
    setFailed(false);
    if (!canPoll || !client) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const next = await client.getHostMetrics();
        if (cancelled) return;
        remember(serverId, next);
        setSample(next);
        setSource(client);
        setFailed(false);
      } catch {
        if (cancelled) return;
        setSource(null);
        setFailed(true);
      } finally {
        if (!cancelled) timer = setTimeout(() => void read(), REFRESH_MS);
      }
    };
    void read();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [canPoll, client, serverId]);

  return { sample, connected, supported, failed, live: canPoll && source === client && !failed };
}

function MetricRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.row}>
      <Text style={styles.label}>{label}</Text>
      <Text style={styles.value}>{value}</Text>
    </View>
  );
}

export function HostMetricsSection({ serverId }: { serverId: string }) {
  const { t, i18n } = useTranslation();
  const { sample, connected, supported, failed, live } = useHostMetrics(serverId);
  const key = "settings.host.metrics" as const;
  const unavailable = t(`${key}.unavailable`);
  const locale = i18n.resolvedLanguage;
  const decimal = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const gib = (bytes: number) => `${decimal.format(bytes / 2 ** 30)} GiB`;
  const isShown = sample && (!connected || supported);
  let message: string | null = null;
  if (!connected) message = t(`${key}.disconnected`);
  else if (!supported) message = t(`${key}.unsupported`);
  else if (failed) message = t(`${key}.failed`);
  else if (!live) message = t(`${key}.loading`);

  return (
    <SettingsSection title={t(`${key}.title`)} testID="host-metrics-section">
      <View style={[settingsStyles.card, styles.card]}>
        {message && <Text style={styles.detail}>{message}</Text>}
        {isShown && (
          <>
            <MetricRow
              label={t(`${key}.cpu`)}
              value={
                sample.cpuPercent === null ? unavailable : `${decimal.format(sample.cpuPercent)}%`
              }
            />
            <MetricRow
              label={t(`${key}.memory`)}
              value={sample.memoryPressure ? t(`${key}.${sample.memoryPressure}`) : unavailable}
            />
            {!sample.disks.some((disk) => disk.kind === "system") && (
              <MetricRow label={t(`${key}.systemDisk`)} value={unavailable} />
            )}
            {sample.disks.map((disk) => (
              <MetricRow
                key={`${disk.kind}:${disk.name ?? ""}`}
                label={
                  disk.kind === "system"
                    ? t(`${key}.systemDisk`)
                    : t(`${key}.mountedDisk`, { name: disk.name ?? unavailable })
                }
                value={`${gib(disk.availableBytes)} / ${gib(disk.totalBytes)}`}
              />
            ))}
            <MetricRow label={t(`${key}.leads`)} value={decimal.format(sample.runningLeadCount)} />
            <Text style={styles.detail} testID={live ? "host-metrics-live" : "host-metrics-stale"}>
              {t(live ? `${key}.sampledAt` : `${key}.staleAt`, {
                time: new Date(sample.sampledAt).toLocaleString(locale),
              })}
            </Text>
          </>
        )}
      </View>
    </SettingsSection>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: { padding: theme.spacing[4], gap: theme.spacing[2] },
  row: { flexDirection: "row", justifyContent: "space-between", gap: theme.spacing[2] },
  label: { flexShrink: 1, color: theme.colors.foreground, fontSize: theme.fontSize.base },
  value: { flexShrink: 0, color: theme.colors.foreground, fontSize: theme.fontSize.base },
  detail: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
