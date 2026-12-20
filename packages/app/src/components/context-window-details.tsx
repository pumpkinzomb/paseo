import { useStableEvent } from "@/hooks/use-stable-event";
import { useCallback, useMemo, useState } from "react";
import { useSessionStore } from "@/stores/session-store";
import { Pill } from "@/components/ui/pill";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { AgentMetric } from "@getpaseo/protocol/agent-types";
import { AgentUsage } from "@/usage";
import { formatTokenCount } from "./context-window-meter.utils";
import { MetricsList } from "./metrics-list";

interface ContextWindowDetailsProps {
  serverId: string;
  agentId: string;
  context: {
    percentage: number;
    usedTokens: number;
    maxTokens: number;
  } | null;
  sessionCost: string | null;
  /** What the provider reports about the session. A reported cost replaces `sessionCost`. */
  sessionMetrics: AgentMetric[];
  /** The hover card and tooltip title themselves; the sheet's header carries the title instead. */
  showTitle: boolean;
  /** Whether the usage cards have a Refresh button; without one they show their freshness. */
  refreshable: boolean;
}

/**
 * What the context window meter opens: how full the window is, what the provider reports about the
 * session, then the usage of the agent's account. The desktop hover card, the native wide tooltip, and the compact sheet all render it.
 */
export function ContextWindowDetails({
  serverId,
  agentId,
  context,
  sessionCost,
  sessionMetrics,
  showTitle,
  refreshable,
}: ContextWindowDetailsProps) {
  const { t } = useTranslation();
  const providerReportsCost = sessionMetrics.some(
    (metric) => metric.label.toLowerCase() === "cost",
  );
  return (
    <>
      <View style={styles.summary}>
        {showTitle ? <Text style={styles.title}>{t("contextWindow.title")}</Text> : null}
        {context ? (
          <>
            <Text style={styles.text}>
              {t("contextWindow.used", { percentage: context.percentage })}
            </Text>
            <Text style={styles.detail}>
              {t("contextWindow.tokens", {
                used: formatTokenCount(context.usedTokens),
                max: formatTokenCount(context.maxTokens),
              })}
            </Text>
          </>
        ) : (
          <Text style={styles.detail}>{t("contextWindow.noData")}</Text>
        )}
        {sessionCost && !providerReportsCost ? (
          <Text style={styles.detail}>{t("contextWindow.sessionCost", { cost: sessionCost })}</Text>
        ) : null}
      </View>
      {refreshable ? (
        <CompactionControl serverId={serverId} agentId={agentId} max={context?.maxTokens} />
      ) : null}
      {sessionMetrics.length > 0 ? <MetricsList metrics={sessionMetrics} /> : null}
      <AgentUsage serverId={serverId} agentId={agentId} refreshable={refreshable} />
    </>
  );
}

const key = "neko.compactionThreshold";
function defaultLimit(max = 0) {
  return max > 500000 ? 500000 : 256000;
}
function CompactionControl({
  serverId,
  agentId,
  max,
}: {
  serverId: string;
  agentId: string;
  max?: number;
}) {
  const { t } = useTranslation();
  const session = useSessionStore((state) => state.sessions[serverId]);
  const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const value = agent?.metadata?.[key];
  const selected = typeof value === "number" ? value : 0;
  const save = useStableEvent(async (next: number) => {
    if (saving || next === selected) return;
    setSaving(true);
    setError(false);
    try {
      if (!session?.client?.isConnected) throw Error();
      await session?.client.setAgentMetadata(agentId, { [key]: next || null });
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  });
  if (
    !agent ||
    !session?.serverInfo?.features?.entityMetadata ||
    !["codex", "claude", "opencode"].includes(agent.provider)
  )
    return null;

  const limit = selected || defaultLimit(max);
  const effective = limit < 100 && max ? Math.floor((max * limit) / 100) : limit;
  const label =
    max && effective < max ? formatTokenCount(effective) : t("contextWindow.nativeLimit");
  const options = [0, 50, 70, 128000, 256000, 400000, 500000];
  if (!options.includes(selected)) options.push(selected);
  return (
    <View style={styles.summary}>
      <Text style={styles.detail}>
        {t("contextWindow.autoCompact")} · {label}
      </Text>
      <View style={styles.choices}>
        {options
          .filter((n) => n < 100 || !max || n < max || n === selected)
          .map((n) => {
            let title = t("contextWindow.defaultLimit");
            if (n) title = n < 100 ? n + "%" : formatTokenCount(n);
            return (
              <LimitChoice
                key={n}
                value={n}
                title={title}
                selected={selected === n}
                disabled={saving}
                save={save}
              />
            );
          })}
      </View>
      {error ? <Text style={styles.detail}>{t("contextWindow.saveFailed")}</Text> : null}
    </View>
  );
}
function LimitChoice({
  value,
  title,
  selected,
  disabled,
  save,
}: {
  value: number;
  title: string;
  selected: boolean;
  disabled: boolean;
  save: (n: number) => Promise<void>;
}) {
  const onPress = useCallback(() => void save(value), [save, value]);
  const state = useMemo(() => ({ selected, disabled }), [selected, disabled]);
  return (
    <Pill
      label={title}
      raised={selected}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={state}
      disabled={disabled}
      onPress={onPress}
    />
  );
}
const styles = StyleSheet.create((theme) => ({
  choices: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[1] },
  summary: {
    gap: theme.spacing[1.5],
    minWidth: 200,
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  text: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: theme.fontSize.base * 1.4,
  },
  detail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
}));
