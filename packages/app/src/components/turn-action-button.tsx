import type { ComponentType, ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ICON_SIZE } from "@/styles/theme";

export function TurnActionTooltip({ text, children }: { text: string; children: ReactNode }) {
  return (
    <Tooltip delayDuration={250} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>
        <View style={turnActionStyles.triggerSlot} collapsable={false}>
          {children}
        </View>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <Text style={turnActionStyles.tooltipText}>{text}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

export function TurnActionButton({
  label,
  tooltip,
  disabled,
  onPress,
  icon: Icon,
  testID,
}: {
  label: string;
  tooltip?: string;
  disabled?: boolean;
  onPress: () => void;
  icon: ComponentType<{ size: number; color: string }>;
  testID?: string;
}) {
  const style = disabled
    ? [turnActionStyles.trigger, turnActionStyles.triggerDisabled]
    : turnActionStyles.trigger;
  return (
    <Tooltip delayDuration={250} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={tooltip}
        aria-disabled={disabled}
        onPress={disabled ? undefined : onPress}
        testID={testID}
        style={style}
      >
        {({ hovered }) => (
          <Icon
            size={ICON_SIZE.sm}
            color={
              hovered && !disabled ? turnActionStyles.hover.color : turnActionStyles.muted.color
            }
          />
        )}
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <Text style={turnActionStyles.tooltipText}>{tooltip ?? label}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

export const turnActionStyles = StyleSheet.create((theme) => ({
  hover: { color: theme.colors.foreground },
  muted: { color: theme.colors.foregroundMuted },
  trigger: {
    padding: theme.spacing[1],
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "transparent",
  },
  triggerDisabled: {
    opacity: theme.opacity[50],
  },
  triggerSlot: {
    alignSelf: "center",
  },
  tooltipText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
}));
