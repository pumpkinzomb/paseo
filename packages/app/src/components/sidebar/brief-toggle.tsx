import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Switch } from "@/components/ui/switch";

export function BriefToggle({
  label,
  hint,
  value,
  disabled,
  onChange,
  testID,
}: {
  label: string;
  hint?: string;
  value: boolean;
  disabled: boolean;
  onChange: () => void;
  testID: string;
}) {
  return (
    <View style={styles.row}>
      <View style={styles.copy}>
        <Text style={styles.label}>{label}</Text>
        {hint && <Text style={styles.hint}>{hint}</Text>}
      </View>
      <Switch
        value={value}
        disabled={disabled}
        onValueChange={onChange}
        accessibilityLabel={label}
        testID={testID}
      />
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  row: { flexDirection: "row", alignItems: "center", gap: 14, paddingVertical: 4 },
  copy: { flex: 1, gap: 3 },
  label: { fontWeight: "500", fontSize: theme.fontSize.base, color: theme.colors.foreground },
  hint: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));
