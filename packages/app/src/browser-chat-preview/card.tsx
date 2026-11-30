import { useState } from "react";
import { Image, Pressable, Text, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ExternalLink, Globe } from "lucide-react-native";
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

function PreviewCard({
  preview,
}: {
  preview: NonNullable<ReturnType<typeof useChatBrowserPreview>>;
}) {
  const { t } = useTranslation();
  const [revealFailed, setRevealFailed] = useState(false);
  const hasBrowser = useBrowserStore((state) => Boolean(state.browsersById[preview.browserId]));
  const unavailable = preview.closed === true || !hasBrowser || revealFailed;
  const action = t(
    unavailable ? "workspace.browser.chatPreview.closed" : "workspace.browser.chatPreview.open",
  );
  const title = preview.title || t("workspace.browser.chatPreview.title");

  return (
    <Pressable
      accessibilityLabel={`${title}: ${action}`}
      accessibilityRole="button"
      accessibilityState={{ disabled: unavailable }}
      disabled={unavailable}
      onPress={() => {
        if (!revealExistingWorkspaceBrowserPage(preview.workspaceKey, preview.browserId)) {
          setRevealFailed(true);
        }
      }}
      style={({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
        styles.card,
        (hovered || pressed) && !unavailable ? styles.engaged : null,
      ]}
      testID="browser-chat-preview"
    >
      {!unavailable && preview.screenshotDataUrl ? (
        <Image
          accessible={false}
          resizeMode="contain"
          source={{ uri: preview.screenshotDataUrl }}
          style={styles.image}
          testID="browser-chat-preview-image"
        />
      ) : null}
      <View style={styles.labelRow}>
        <Globe size={16} color={styles.icon.color} />
        <View style={styles.labels}>
          <Text numberOfLines={1} style={styles.title}>
            {title}
          </Text>
          <Text numberOfLines={1} style={styles.description}>
            {action}
          </Text>
        </View>
        {!unavailable ? <ExternalLink size={14} color={styles.icon.color} /> : null}
      </View>
    </Pressable>
  );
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
    maxWidth: 360,
    marginVertical: theme.spacing[2],
    borderWidth: 1,
    borderColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.md,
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
  labelRow: {
    padding: theme.spacing[2],
    flexDirection: "row",
    gap: theme.spacing[2],
    alignItems: "center",
  },
  labels: {
    flex: 1,
    minWidth: 0,
  },
  title: {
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
