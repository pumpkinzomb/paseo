import { useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import { TreeChevron } from "@/components/tree-primitives";

export function SidebarRecoverySummary({ id, count }: { id: string; count: number }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  return (
    <View>
      <PressHighlight
        testID={`sidebar-room-recovery-details-${id}`}
        accessibilityRole="button"
        aria-expanded={expanded}
        onPress={() => setExpanded((value) => !value)}
        style={styles.row}
      >
        <TreeChevron expanded={expanded} />
        <Text style={styles.label} numberOfLines={1}>
          {t("sidebar.workspace.subSessions.needsReview")} ({count})
        </Text>
      </PressHighlight>
      {expanded ? (
        <Text style={[styles.label, styles.detail]}>
          {t("sidebar.workspace.subSessions.ownershipUnavailable")}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minHeight: 26,
    paddingHorizontal: theme.spacing[2],
  },
  label: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  detail: { paddingLeft: theme.spacing[4] },
}));
