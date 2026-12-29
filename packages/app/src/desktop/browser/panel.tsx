import { StyleSheet } from "react-native-unistyles";
import { useMemo } from "react";
import { Image, ScrollView, Text } from "react-native";
import Globe from "lucide-react-native/icons/globe";
import invariant from "tiny-invariant";
import { BrowserPane } from "@/desktop/browser/pane";
import { usePaneContext, usePaneFocus } from "@/panels/pane-context";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { definePanel, type PanelDescriptor, type PanelIconProps } from "@/panels/panel-registry";
import { browserTabLabel } from "@/panels/tab-labels";
import { useBrowserStore } from "@/desktop/browser/store";
import { useWorkspaceDirectory } from "@/stores/session-store-hooks";

function createBrowserTabIcon(faviconUrl: string | null) {
  return function BrowserTabIcon({ size, color }: PanelIconProps) {
    const source = useMemo(() => (faviconUrl ? { uri: faviconUrl } : undefined), []);
    const imageStyle = useMemo(() => ({ width: size, height: size, borderRadius: 3 }), [size]);

    if (faviconUrl) {
      return <Image accessibilityIgnoresInvertColors source={source} style={imageStyle} />;
    }

    return <Globe size={size} color={color} />;
  };
}

function useBrowserPanelDescriptor(target: {
  kind: "browser";
  browserId: string;
}): PanelDescriptor {
  const browser = useBrowserStore((state) => state.browsersById[target.browserId] ?? null);
  const url = browser?.url ?? "about:blank";
  // The tab rail publishes a new presentation whenever the icon component changes.
  const faviconUrl = browser?.faviconUrl ?? null;
  const icon = useMemo(() => createBrowserTabIcon(faviconUrl), [faviconUrl]);
  const label = browserTabLabel({ title: browser?.title ?? "", url });

  return {
    label,
    subtitle: url,
    tooltip: url || label,
    titleState: "ready",
    icon,
    statusBucket: browser?.isLoading ? "running" : null,
  };
}

const reader = StyleSheet.create((theme) => ({
  padding: { padding: 18 },
  text: { color: theme.colors.foreground, fontSize: 14, lineHeight: 22 },
}));
function BrowserPanel() {
  const { workspace, target } = usePaneContext();
  const reading = useBrowserStore((state) =>
    target.kind === "browser" ? state.browsersById[target.browserId]?.reading : undefined,
  );
  const { serverId, workspaceId } = workspace;
  const { focusPane, isInteractive, isWorkspaceFocused } = usePaneFocus();
  const cwd = useWorkspaceDirectory(serverId, workspaceId);
  invariant(target.kind === "browser", "BrowserPanel requires browser target");
  if (reading)
    return (
      <ScrollView contentContainerStyle={reader.padding}>
        <Text selectable style={reader.text}>
          {reading.text}
          {reading.truncated ? "…" : ""}
        </Text>
      </ScrollView>
    );
  return (
    // A retained room can still have its browser selected in its own tabs.
    // Its workspace must also be on screen; pane keyboard focus is separate.
    <RetainedPanelActivity active={isWorkspaceFocused}>
      <BrowserPane
        browserId={target.browserId}
        serverId={serverId}
        workspaceId={workspaceId}
        cwd={cwd}
        isInteractive={isInteractive}
        onFocusPane={focusPane}
      />
    </RetainedPanelActivity>
  );
}

export const browserPanelRegistration = definePanel("browser", {
  component: BrowserPanel,
  useDescriptor: useBrowserPanelDescriptor,
});
