import { useMemo } from "react";
import Copy from "lucide-react-native/icons/copy";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import ArrowLeftToLine from "lucide-react-native/icons/arrow-left-to-line";
import ArrowRightToLine from "lucide-react-native/icons/arrow-right-to-line";
import CopyX from "lucide-react-native/icons/copy-x";
import Pencil from "lucide-react-native/icons/pencil";
import Archive from "lucide-react-native/icons/archive";
import Trash from "lucide-react-native/icons/trash";
import X from "lucide-react-native/icons/x";
import { withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import type { WorkspaceTabMenuEntry } from "./workspace-tab-menu";

type MenuIcon = NonNullable<Extract<WorkspaceTabMenuEntry, { kind: "item" }>["icon"]>;

const icons = {
  copy: withUnistyles(Copy),
  "rotate-cw": withUnistyles(RotateCw),
  "arrow-left-to-line": withUnistyles(ArrowLeftToLine),
  "arrow-right-to-line": withUnistyles(ArrowRightToLine),
  "copy-x": withUnistyles(CopyX),
  pencil: withUnistyles(Pencil),
  archive: withUnistyles(Archive),
  trash: withUnistyles(Trash),
  x: withUnistyles(X),
};

const muted = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const danger = (theme: Theme) => ({ color: theme.colors.destructive });

function WorkspaceTabMenuLeadingIcon({
  icon,
  destructive,
}: {
  icon: MenuIcon;
  destructive: boolean;
}) {
  const Icon = icons[icon];
  return <Icon size={16} uniProps={destructive ? danger : muted} />;
}

export function useWorkspaceTabMenuLeadingIcon(icon: MenuIcon | undefined, destructive = false) {
  return useMemo(
    () =>
      icon ? <WorkspaceTabMenuLeadingIcon icon={icon} destructive={destructive} /> : undefined,
    [icon, destructive],
  );
}
