import { shouldMountExplorerContent } from "@/mobile-panels/model";
import { isNative } from "@/constants/platform";
import { usePanelStore } from "@/stores/panel-store";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  FileExplorerCloseGestureContext,
  useCloseFileExplorerGesture,
} from "@/mobile-panels/gestures";
import { useIsMobilePanelActive } from "@/mobile-panels/provider";
import { MobilePanelOverlay } from "@/mobile-panels/presentation";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { useTrailingRegionLayout } from "@/shell-layout/provider";
import { ResizableDockFrame } from "@/shell-layout/resizable-dock-frame";
import { useLatchedBoolean } from "@/hooks/use-latched-boolean";
import {
  selectIsExplorerSidebarVisible,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { useExplorerGeometry } from "./geometry";
import type { ExplorerFrameProps } from "./frame-props";

/** Builds its children the first time they are needed, then keeps them and their state. */
function MountOnFirstUse({ needed, children }: { needed: boolean; children: ReactNode }) {
  return useLatchedBoolean(needed) ? children : null;
}

function ExplorerFrameBase({
  children,
  surfaceColor,
  isWorkspaceActive,
  persistenceKey,
}: ExplorerFrameProps) {
  const trailing = useTrailingRegionLayout();
  const containerWidth = trailing.containerWidth;
  const overlay = trailing.placement === "overlay";
  const dockOpen = trailing.placement === "dock";
  const settledOpen = useIsMobilePanelActive("file-explorer");
  const requested = usePanelStore((state) => state.mobilePanel.target === "file-explorer");
  const [previewReady, setPreviewReady] = useState(false);
  useEffect(() => {
    if (!isNative || !overlay || previewReady) return;
    const task = requestIdleCallback(() => setPreviewReady(true));
    return () => cancelIdleCallback(task);
  }, [overlay, previewReady]);
  const active = isWorkspaceActive && (overlay ? settledOpen : dockOpen);
  // `trailing` follows the route, so during a switch it can still say "dock" for the last
  // workspace. Only this workspace's own visibility may build its content.
  const openHere = useWorkspaceLayoutStore((state) =>
    selectIsExplorerSidebarVisible(state, persistenceKey),
  );
  // A docked Explorer needs content once it is on screen. An overlay also needs it before a swipe
  // reveals it, which only native can defer to idle time.
  const contentNeeded = overlay
    ? shouldMountExplorerContent({ defer: isNative, requested, previewReady })
    : active && openHere;
  const resizeEnabled = isWorkspaceActive && dockOpen;
  const { gesture, gestureRef } = useCloseFileExplorerGesture(isWorkspaceActive && overlay);
  const resize = useWorkspaceLayoutStore((state) => state.resizeExplorerSidebar);
  const resolvedWidth = trailing.width;
  const onResize = useCallback(
    (width: number) => {
      if (width === resolvedWidth) return;
      resize(persistenceKey, width);
    },
    [persistenceKey, resize, resolvedWidth],
  );
  const geometry = useExplorerGeometry({
    width: resolvedWidth,
    minWidth: trailing.minWidth,
    containerWidth,
    insets: trailing.insets,
    overlay,
    resizeEnabled,
    onResize,
  });
  return (
    <RetainedPanelActivity active={active} keepsContent={overlay && isWorkspaceActive}>
      <FileExplorerCloseGestureContext value={gestureRef}>
        <MobilePanelOverlay
          panel="file-explorer"
          closeGesture={gesture}
          presentation={overlay ? "overlay" : "dock"}
          dockVisible={dockOpen}
          panelStyle={[{ backgroundColor: surfaceColor }, geometry.panelStyle]}
        >
          <ResizableDockFrame
            width={geometry.dockWidth}
            docked={!overlay}
            dragging={geometry.dragging}
            dragWidth={geometry.dragWidth}
          >
            <View style={styles.content}>
              {resizeEnabled ? geometry.resizeHandle : null}
              <MountOnFirstUse key={persistenceKey} needed={contentNeeded}>
                {children}
              </MountOnFirstUse>
            </View>
          </ResizableDockFrame>
        </MobilePanelOverlay>
      </FileExplorerCloseGestureContext>
    </RetainedPanelActivity>
  );
}
export const ExplorerFrame = withUnistyles(ExplorerFrameBase, (theme) => ({
  surfaceColor: theme.colors.surfaceSidebar,
}));
const styles = StyleSheet.create({
  content: { flex: 1, minHeight: 0 },
});
