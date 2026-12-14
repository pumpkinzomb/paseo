import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { readCursorPools } from "./cursor-pools";
import { formatPct } from "./format";
import { useUsageHostReports } from "./queries";

export function CursorPoolNote() {
  const { t } = useTranslation();
  return <Text style={styles.text}>{t("providerUsage.cursorPools.note")}</Text>;
}

export function CursorPoolSummary({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const { reports, settled } = useUsageHostReports({ serverId });
  const accounts = reports.flatMap((entry) => {
    const pools = readCursorPools(entry);
    return pools.length ? [{ entry, pools }] : [];
  });
  return (
    <View style={styles.summary} testID="cursor-picker-pool-summary">
      {accounts.map(({ entry, pools }) => (
        <Text key={entry.id} style={styles.text}>
          {entry.account.label ? entry.account.label + ": " : ""}
          {pools
            .map(({ labelKey, used }) =>
              t("providerUsage.cursorPools.used", { pool: t(labelKey), value: formatPct(used) }),
            )
            .join(" · ")}
        </Text>
      ))}
      {settled && accounts.length === 0 ? (
        <Text style={styles.text}>{t("providerUsage.cursorPools.unavailable")}</Text>
      ) : null}
      <CursorPoolNote />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  summary: { paddingHorizontal: theme.spacing[3], paddingVertical: theme.spacing[2] },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
