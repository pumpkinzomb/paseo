import { useCallback, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Text,
  View,
  type PressableStateCallbackType,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PressHighlight } from "@/components/ui/press-highlight";
import ExternalLink from "lucide-react-native/icons/external-link";
import Globe from "lucide-react-native/icons/globe";
import { useTranslation } from "react-i18next";
import { useBrowserStore } from "@/desktop/browser/store";
import { revealExistingWorkspaceBrowserPage } from "@/desktop/browser/workspace-navigation";
import { useChatBrowserPreview } from "./store";

export function BrowserChatPreview({
  workspaceKey,
  agentId,
  browserId,
}: {
  workspaceKey: string;
  agentId: string;
  browserId: string;
}) {
  const preview = useChatBrowserPreview(workspaceKey, agentId, browserId);
  if (!preview) return null;
  return (
    <View style={styles.streamWrapper}>
      <PreviewCard
        key={JSON.stringify([workspaceKey, agentId, preview.browserId])}
        preview={preview}
      />
    </View>
  );
}

function previewAction(unavailable: boolean, isolated: boolean) {
  if (unavailable) return "workspace.browser.chatPreview.closed";
  if (isolated) return "workspace.browser.chatPreview.background";
  return "workspace.browser.chatPreview.open";
}

function PreviewCard({
  preview,
}: {
  preview: NonNullable<ReturnType<typeof useChatBrowserPreview>>;
}) {
  const { t } = useTranslation();
  const [revealFailed, setRevealFailed] = useState(false);
  const isolated = useBrowserStore((state) =>
    Boolean(state.browsersById[preview.browserId]?.agentScopeKey),
  );
  const hasBrowser = useBrowserStore((state) => Boolean(state.browsersById[preview.browserId]));
  const unavailable = preview.closed === true || !hasBrowser || revealFailed;
  const action = t(previewAction(unavailable, isolated));
  const frame = unavailable ? null : preview.screenshotDataUrl;
  const title = preview.title || preview.hostname || t("workspace.browser.chatPreview.title");

  const openTab = useCallback(() => {
    if (!revealExistingWorkspaceBrowserPage(preview.workspaceKey, preview.browserId))
      setRevealFailed(true);
  }, [preview.workspaceKey, preview.browserId]);
  const imageSource = useMemo(() => (frame ? { uri: frame } : null), [frame]);
  const disabled = unavailable || isolated;
  const state = useMemo(() => ({ disabled }), [disabled]);

  return (
    <PressHighlight
      accessibilityLabel={`${title}: ${action}`}
      accessibilityRole="button"
      accessibilityState={state}
      disabled={disabled}
      onPress={openTab}
      style={disabled ? styles.card : cardStyle}
      highlightStyle={styles.engaged}
      testID="browser-chat-preview"
    >
      <View style={[styles.labelRow, frame ? styles.toolbar : null]}>
        {preview.pending && !unavailable ? (
          <ActivityIndicator size={14} color={styles.icon.color} />
        ) : (
          <Globe size={14} color={styles.icon.color} />
        )}
        <View style={[styles.labels, frame ? styles.caption : null]}>
          <Text numberOfLines={1} style={styles.title}>
            {title}
          </Text>
          {frame && preview.hostname && preview.hostname !== title ? (
            <Text numberOfLines={1} style={styles.domain}>
              {preview.hostname}
            </Text>
          ) : null}
          {!frame || isolated ? (
            <Text numberOfLines={1} style={styles.description}>
              {action}
            </Text>
          ) : null}
        </View>
        {!disabled ? <ExternalLink size={14} color={styles.icon.color} /> : null}
      </View>
      {imageSource ? (
        <Image
          accessible={false}
          resizeMode="contain"
          source={imageSource}
          style={styles.image}
          testID="browser-chat-preview-image"
        />
      ) : null}
    </PressHighlight>
  );
}

function cardStyle({ hovered }: PressableStateCallbackType & { hovered?: boolean }) {
  return [styles.card, hovered ? styles.engaged : null];
}

const styles = StyleSheet.create((theme) => ({
  streamWrapper: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  card: {
    alignSelf: "flex-start",
    width: "100%",
    maxWidth: 400,
    marginVertical: theme.spacing[2],
    borderWidth: 1,
    borderColor: theme.colors.surface2,
    borderRadius: 12,
    backgroundColor: theme.colors.surface1,
    overflow: "hidden",
  },
  engaged: {
    backgroundColor: theme.colors.surface2,
  },
  image: {
    width: "100%",
    aspectRatio: 16 / 9,
    backgroundColor: theme.colors.surface0,
  },
  toolbar: {
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.surface2,
    minHeight: 36,
  },
  caption: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  domain: { maxWidth: "45%", color: theme.colors.foregroundMuted, fontSize: 11 },
  labelRow: {
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    flexDirection: "row",
    gap: theme.spacing[2],
    alignItems: "center",
  },
  labels: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    minWidth: 0,
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: 13,
    fontWeight: "600",
  },
  description: {
    color: theme.colors.foregroundMuted,
    fontSize: 12,
  },
  icon: {
    color: theme.colors.foregroundMuted,
  },
}));
