import Laptop from "lucide-react-native/icons/laptop";
import CalendarDays from "lucide-react-native/icons/calendar-days";
import { useCallback, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Mail from "lucide-react-native/icons/mail";
import Calendar from "lucide-react-native/icons/calendar";
import Bell from "lucide-react-native/icons/bell";
import ListChecks from "lucide-react-native/icons/list-checks";
import Right from "lucide-react-native/icons/chevron-right";
import Down from "lucide-react-native/icons/chevron-down";
import { PressHighlight } from "@/components/ui/press-highlight";
const icons = {
  mail: withUnistyles(Mail, (t) => ({ color: t.colors.foreground })),
  calendar: withUnistyles(Calendar, (t) => ({ color: t.colors.foreground })),
  reminders: withUnistyles(Bell, (t) => ({ color: t.colors.foreground })),
  promises: withUnistyles(ListChecks, (t) => ({ color: t.colors.foreground })),
};
const expanded = { expanded: true };
const collapsed = { expanded: false };
const Next = withUnistyles(Right, (t) => ({ color: t.colors.foregroundMuted }));
const Less = withUnistyles(Down, (t) => ({ color: t.colors.foregroundMuted }));
export function ConnectionRow({
  title,
  detail,
  kind,
  initial = false,
  children,
}: {
  title: string;
  detail?: string;
  kind: keyof typeof icons;
  initial?: boolean;
  children: ReactNode;
}) {
  const [open, set] = useState(initial);
  const toggle = useCallback(() => set((v) => !v), []);
  const Icon = icons[kind];
  const Arrow = open ? Less : Next;

  return (
    <View style={styles.group}>
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityState={open ? expanded : collapsed}
        style={styles.row}
        highlightStyle={styles.hover}
        onPress={toggle}
      >
        <Icon size={18} />
        <View style={styles.copy}>
          <Text style={styles.title}>{title}</Text>
          {!!detail && <Text style={styles.detail}>{detail}</Text>}
        </View>
        <Arrow size={15} />
      </PressHighlight>
      {open && <View style={styles.content}>{children}</View>}
    </View>
  );
}
const Mac = withUnistyles(Laptop, (t) => ({ color: t.colors.foregroundMuted }));
const Cloud = withUnistyles(CalendarDays, (t) => ({ color: t.colors.foregroundMuted }));
export function CalendarSource({
  mac,
  title,
  count,
  open,
  onPress,
  disabled,
}: {
  mac?: boolean;
  title: string;
  count: number;
  open: boolean;
  onPress: () => void;
  disabled: boolean;
}) {
  const Symbol = mac ? Mac : Cloud;
  const Arrow = open ? Less : Next;
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={open ? expanded : collapsed}
      disabled={disabled}
      onPress={onPress}
      style={styles.source}
      highlightStyle={styles.hover}
    >
      <Symbol size={16} />
      <Text style={styles.sourceLabel}>{title}</Text>
      {count > 0 && <Text style={styles.detail}>{count}</Text>}
      <Arrow size={14} />
    </PressHighlight>
  );
}
const styles = StyleSheet.create((t) => ({
  source: {
    minHeight: 42,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: t.colors.surface1,
    borderRadius: 9,
  },
  sourceLabel: { flex: 1, color: t.colors.foreground, fontSize: t.fontSize.sm, fontWeight: "500" },
  group: { borderRadius: 14, backgroundColor: t.colors.surface2, overflow: "hidden" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 50,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  copy: { flex: 1, gap: 3 },
  hover: { backgroundColor: t.colors.surfaceHover },
  title: { fontSize: t.fontSize.base, fontWeight: "500", color: t.colors.foreground },
  detail: { fontSize: t.fontSize.sm, color: t.colors.foregroundMuted },
  content: { paddingHorizontal: 14, paddingBottom: 14, gap: 10 },
}));
