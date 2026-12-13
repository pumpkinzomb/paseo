import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { CircleHelp } from "lucide-react-native";
import { DensityIcon } from "@/components/ui/density-icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

export function SidebarOwnershipReviewRow({ id, children }: { id: string; children: ReactNode }) {
  const { t } = useTranslation();
  const message = t("sidebar.workspace.subSessions.ownershipUnavailable");
  return (
    <View style={styles.row}>
      <View style={styles.item}>{children}</View>
      <Tooltip enabledOnMobile>
        <TooltipTrigger
          accessibilityRole="button"
          accessibilityLabel={message}
          testID={`sidebar-ownership-review-${id}`}
          style={styles.marker}
        >
          <DensityIcon icon={CircleHelp} size="sm" color="foregroundMuted" />
        </TooltipTrigger>
        <TooltipContent side="right" maxWidth={220}>
          <Text style={styles.details}>{message}</Text>
        </TooltipContent>
      </Tooltip>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: { flexDirection: "row", alignItems: "center", minWidth: 0 },
  item: { flex: 1, minWidth: 0 },
  marker: { width: 24, height: 24, alignItems: "center", justifyContent: "center", flexShrink: 0 },
  details: { color: theme.colors.popoverForeground, fontSize: theme.fontSize.sm },
}));
