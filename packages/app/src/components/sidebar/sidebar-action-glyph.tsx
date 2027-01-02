import type { ComponentProps } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { DensityIcon } from "@/components/ui/density-icon";
import { SIDEBAR_ACTION_INK, SIDEBAR_ACTION_RADIUS } from "./sidebar-metrics";

// Keep pointer feedback compact while preserving the parent button's touch target.
export function SidebarActionGlyph({
  icon,
  hovered,
  pressed,
}: {
  icon: ComponentProps<typeof DensityIcon>["icon"];
  hovered?: boolean;
  pressed?: boolean;
}) {
  return (
    <View testID="sidebar-action-glyph" style={[styles.box, (hovered || pressed) && styles.active]}>
      <DensityIcon icon={icon} size="sm" color="foregroundMuted" />
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  box: {
    width: SIDEBAR_ACTION_INK,
    height: SIDEBAR_ACTION_INK,
    borderRadius: SIDEBAR_ACTION_RADIUS,
    alignItems: "center",
    justifyContent: "center",
  },
  active: { backgroundColor: theme.colors.interactionHighlight },
}));
