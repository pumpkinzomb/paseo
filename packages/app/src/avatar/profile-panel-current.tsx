import { useMemo } from "react";
import { View, type ViewStyle } from "react-native";
import { profileGlassPalette } from "./profile-glass-palette";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
const frame: ViewStyle = { position: "absolute", bottom: 0, left: 0, right: 0, overflow: "hidden" };
const styles = StyleSheet.create((theme) => ({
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
  const { theme: { colors } } = useUnistyles();
  const placement = useMemo(() => [frame, { top }], [top]);
  return (
    <View pointerEvents="none" accessible={false} style={placement}>
      <View
        style={[
          styles.field,
          tone && {
            backgroundColor: profileGlassPalette(colors, tone).reflection,
            top: -40,
            right: -60,
            opacity: 0.1,
          },
        ]}
      />
    </View>
  );
}
