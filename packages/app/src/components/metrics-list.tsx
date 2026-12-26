import { useTranslation } from "react-i18next";
import { memo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { AgentMetric } from "@getpaseo/protocol/agent-types";

// Preserve provider-specific rows and the distinction between a turn and its last request.
const labels = new Map([
  ["Model", "모델"],
  ["Tokens", "입력 ↑ · 출력 ↓"],
  ["Cache", "캐시 적중률"],
  ["Cache (last reply)", "최근 응답 캐시 적중률"],
  ["Cache (last turn)", "최근 턴 캐시 적중률"],
  ["Total input", "전체 입력"],
  ["Uncached input", "새 입력"],
  ["Cache read", "캐시 읽기"],
  ["Cache write", "캐시 쓰기"],
  ["Output", "출력"],
  ["Context", "컨텍스트"],
  ["Elapsed", "소요 시간"],
  ["Model time", "모델 처리 시간"],
  ["Tool time", "도구 실행 시간"],
  ["TTFT", "첫 토큰까지"],
  ["Average TTFT", "평균 첫 토큰까지"],
  ["Steps", "단계"],
  ["Speed", "속도"],
  ["Cost", "비용"],
]);
const order = [...labels.keys()];
const lastRequest = " (last request)";
function baseLabel(label: string) {
  return label.endsWith(lastRequest) ? label.slice(0, -lastRequest.length) : label;
}
function rank(label: string) {
  const index = order.indexOf(baseLabel(label));
  return index < 0 ? order.length : index;
}
function displayLabel(label: string, korean: boolean) {
  const key = baseLabel(label);
  if (!korean) return key === "Cache" ? "Cache hit" + label.slice(key.length) : label;
  return (labels.get(key) ?? key) + (label === key ? "" : " (최근 요청)");
}
function orderedMetrics(metrics: AgentMetric[]) {
  const rows = [...metrics];
  if (!rows.some((m) => baseLabel(m.label) === "Tokens"))
    rows.push({ label: "Tokens", value: "—" });
  if (
    !rows.some((m) =>
      ["Cache", "Cache (last reply)", "Cache (last turn)"].includes(baseLabel(m.label)),
    )
  )
    rows.push({ label: "Cache", value: "—" });
  return rows.sort((a, b) => rank(a.label) - rank(b.label));
}

export const MetricsList = memo(function MetricsList({
  metrics,
  testID,
}: {
  metrics: AgentMetric[];
  testID?: string;
}) {
  const { i18n } = useTranslation();
  const korean = i18n.language?.startsWith("ko") ?? false;
  return (
    <View style={styles.list} testID={testID}>
      {orderedMetrics(metrics).map((metric) => (
        <View key={metric.label} style={styles.row}>
          <Text style={styles.label} numberOfLines={1}>
            {displayLabel(metric.label, korean)}
          </Text>
          <Text style={[styles.value, toneStyle(metric.tone)]} numberOfLines={1}>
            {metric.value}
          </Text>
        </View>
      ))}
    </View>
  );
});

function toneStyle(tone: AgentMetric["tone"]) {
  switch (tone) {
    case "ok":
      return styles.ok;
    case "warning":
      return styles.warning;
    case "danger":
      return styles.danger;
    default:
      return null;
  }
}

const styles = StyleSheet.create((theme) => ({
  list: {
    gap: theme.spacing[1.5],
  },
  row: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: theme.spacing[3],
  },
  label: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
  },
  value: {
    flexGrow: 1,
    flexShrink: 1,
    textAlign: "right",
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.fontSize.sm * 1.4,
    fontVariant: ["tabular-nums"],
  },
  ok: { color: theme.colors.statusSuccess },
  warning: { color: theme.colors.statusWarning },
  danger: { color: theme.colors.statusDanger },
}));
