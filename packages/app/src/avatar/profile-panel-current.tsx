import { useMemo } from "react";
import { View, type ViewStyle } from "react-native";
import { profileGlassPalette } from "./profile-glass-palette";
import { StyleSheet } from "react-native-unistyles";
const frame: ViewStyle = { position: "absolute", bottom: 0, left: 0, right: 0, overflow: "hidden" };
const styles = StyleSheet.create((theme) => ({
  soul: { backgroundColor: profileGlassPalette(theme.colors, "identity").reflection },
  memory: { backgroundColor: profileGlassPalette(theme.colors, "memory").reflection },
  field: {
    position: "absolute",
    width: 200,
    height: 240,
    borderRadius: 120,
    right: -110,
    top: 90,
    backgroundColor: theme.colors.accent,
    opacity: 0.07,
  },
}));
// Native retains a quiet static field rather than starting an animation loop.
export function ProfilePanelCurrent({ top, tone }: { top: number; tone?: "identity" | "memory" }) {
  const placement = useMemo(() => [frame, { top }], [top]);
  return (
    <View pointerEvents="none" accessible={false} style={placement}>
      <View
        style={[
          styles.field,
          tone && styles[tone === "identity" ? "soul" : "memory"],
          tone && {
            top: -40,
            right: -60,
            opacity: 0.1,
          },
        ]}
      />
    </View>
  );
}
