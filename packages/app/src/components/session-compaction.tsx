import {
  COMPACTION_KEY as key,
  PASEO_COMPACTION_CEILING,
  paseoCompactionCeiling,
} from "@getpaseo/protocol/context-compaction";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useCallback, useMemo, useState } from "react";
import { useSessionStore } from "@/stores/session-store";
import { Pill } from "@/components/ui/pill";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { formatTokenCount } from "./context-window-meter.utils";

function formatLimit(selected: number, provider: string, max?: number) {
  const limit = selected || PASEO_COMPACTION_CEILING;
  if (!max) return limit < 100 ? limit + "%" : formatTokenCount(limit);
  const effective = paseoCompactionCeiling(max, selected, provider);
  if (effective === undefined) return null;
  // The latest measurement can predate a model change or a larger window on resume.
  // Keep the actual percentage visible even when the derived token count is stale.
  return limit < 100 ? `${limit}% (≈${formatTokenCount(effective)})` : formatTokenCount(effective);
}
export function SessionCompaction({
  serverId,
  agentId,
  max: reportedMax,
  editable = false,
}: {
  serverId: string;
  agentId: string;
  max?: number;
  editable?: boolean;
}) {
  const { t } = useTranslation();
  const session = useSessionStore((state) => state.sessions[serverId]);
  const agent = session && (session.agents.get(agentId) ?? session.agentDetails.get(agentId));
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
      await session.client.setAgentMetadata(agentId, { [key]: next || null });
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  });
  if (
    !agent ||
    !session.serverInfo?.features?.entityMetadata ||
    !["codex", "claude", "opencode"].includes(agent.provider)
  )
    return null;

  const max = reportedMax ?? agent.lastUsage?.contextWindowMaxTokens ?? undefined;
  const label = formatLimit(selected, agent.provider, max) ?? t("contextWindow.nativeLimit");
  const heading = (
    <Text style={styles.detail}>
      {t("contextWindow.autoCompact")} · {label}
    </Text>
  );
  if (!editable) return heading;
  const options = [0, 50, 65, 70, 128000, 256000, 400000, 512000];
  if (!options.includes(selected)) options.push(selected);
  return (
    <View style={styles.summary}>
      {heading}
      <View style={styles.choices}>
        {options
          .filter((n) => n < 100 || !max || n < max || n === selected)
          .map((n) => {
            let title = t("contextWindow.defaultLimit") + " · " + PASEO_COMPACTION_CEILING + "%";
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
    padding: theme.spacing[2],
  },
  detail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
}));
