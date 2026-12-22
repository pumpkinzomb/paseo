import type { ReactElement, RefObject } from "react";
import { Text, View } from "react-native";
import type { LucideIcon } from "lucide-react-native";
import { StyleSheet } from "react-native-unistyles";
import { DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { DensityIcon } from "@/components/ui/density-icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { density } from "@/styles/density";
import { SidebarFooterIconHighlight } from "./sidebar-footer-icon-highlight";

/**
 * A footer icon that opens a menu. Sized and drawn like the footer's other icon buttons; the
 * tooltip stays out of the way while the menu is open.
 */
export function SidebarFooterMenuTrigger({
  icon,
  label,
  menuOpen,
  testID,
  noticeLabel,
  buttonRef,
}: {
  icon: LucideIcon;
  label: string;
  menuOpen: boolean;
  testID: string;
  noticeLabel?: string;
  buttonRef?: RefObject<View | null>;
}): ReactElement {
  return (
    <Tooltip delayDuration={300} enabledOnDesktop={!menuOpen}>
      <TooltipTrigger asChild>
        <View ref={buttonRef} collapsable={false}>
          <DropdownMenuTrigger
            style={styles.trigger}
            testID={testID}
            accessibilityRole="button"
            accessibilityLabel={noticeLabel ? `${label}. ${noticeLabel}` : label}
          >
            {({ hovered, pressed, open }) => (
              <>
                <SidebarFooterIconHighlight visible={pressed || open} />
                <DensityIcon
                  icon={icon}
                  size="md"
                  color={hovered ? "foreground" : "foregroundMuted"}
                />
                {noticeLabel ? (
                  <View
                    pointerEvents="none"
                    accessible={false}
                    style={styles.noticeDot}
                    testID={`${testID}-upstream-dot`}
                  />
                ) : null}
              </>
            )}
          </DropdownMenuTrigger>
        </View>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <Text style={styles.tooltipText}>{label}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  trigger: {
    width: density.iconButton,
    height: density.iconButton,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[1],
  },
  noticeDot: {
    position: "absolute",
    top: 2,
    right: 2,
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: theme.colors.destructive,
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));
