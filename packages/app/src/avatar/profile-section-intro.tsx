import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ProfilePanelCurrent } from "./profile-panel-current";
import type { ProfileGlassTone } from "./profile-glass-palette";

export function ProfileSectionIntro({
  tone,
  title,
  detail,
}: {
  tone: ProfileGlassTone;
  title: string;
  detail: string;
}) {
  return (
    <View
      style={styles.card}
      testID={tone === "identity" ? "profile-soul-intro" : "profile-memory-intro"}
    >
      <ProfilePanelCurrent top={0} tone={tone} />
      <Text accessibilityRole="header" style={styles.title}>
        {title}
      </Text>
      <Text style={styles.detail}>{detail}</Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    backgroundColor: theme.colors.surfaceWorkspace,
    borderRadius: 16,
    overflow: "hidden",
    position: "relative",
    padding: 16,
    gap: 6,
  },
  title: {
    color: theme.colors.foreground,
    fontWeight: "600",
    fontSize: theme.fontSize.base,
  },
  detail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
