import { useMemo } from "react";
import { View, type ViewStyle } from "react-native";
const frame: ViewStyle = { position: "absolute", bottom: 0, left: 0, right: 0, overflow: "hidden" };
const field: ViewStyle = {
  position: "absolute",
  width: 200,
  height: 240,
  borderRadius: 120,
  right: -110,
  top: 90,
  backgroundColor: "#14201A",
};
// Native retains a quiet static field rather than starting an animation loop.
export function ProfilePanelCurrent({ top }: { top: number }) {
  const placement = useMemo(() => [frame, { top }], [top]);
  return (
    <View pointerEvents="none" accessible={false} style={placement}>
      <View style={field} />
    </View>
  );
}
