import { WorkspaceRelocationRecovery } from "@/file-explorer/workspace-relocation-recovery";
import { WorkspaceFolderRecovery } from "@/file-explorer/workspace-folder-recovery";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { Text, View } from "react-native";
import Files from "lucide-react-native/icons/files";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import invariant from "tiny-invariant";
import { FileExplorerPane } from "@/components/file-explorer-pane";
import { usePaneContext } from "@/panels/pane-context";
import { definePanel, type PanelPresentation } from "@/panels/panel-registry";
import { useAddFileToChat } from "@/panels/use-add-file-to-chat";
import { useWorkspace, useWorkspaceDirectory } from "@/stores/session-store-hooks";

const ThemedFiles = withUnistyles(Files);
const filesPanelPresentation = {
  label: (t) => t("panels.files.label"),
  subtitle: (t) => t("panels.files.subtitle"),
  tooltip: (t) => t("panels.files.tooltip"),
  icon: ThemedFiles,
} satisfies PanelPresentation;

function FilesPanel() {
  const { t } = useTranslation();
  const { serverId, workspaceId, target, openPreferredTarget, openTargetToSide } = usePaneContext();
  const workspaceRoot = useWorkspaceDirectory(serverId, workspaceId);
  const workspace = useWorkspace(serverId, workspaceId);
  const hasGitBinding = workspace?.projectKind === "git" || workspace?.workspaceKind === "worktree";
  const client = useHostRuntimeClient(serverId);
  const supportsFolderReassignment = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.workspaceFolderReassign === true,
  );
  const { addFile, canAddToChat } = useAddFileToChat({ serverId, workspaceId });
  invariant(target.kind === "files", "FilesPanel requires files target");
  const onOpenFile = useCallback(
    (path: string) => openPreferredTarget({ kind: "file", path }, "explorerFiles"),
    [openPreferredTarget],
  );
  const onOpenFileToSide = useCallback(
    (path: string) => openTargetToSide?.({ kind: "file", path }),
    [openTargetToSide],
  );
  if (!workspaceRoot) {
    return (
      <View style={styles.centerState}>
        <Text>{t("panels.file.directoryMissing")}</Text>
      </View>
    );
  }
  const key = JSON.stringify([serverId, workspaceId, workspaceRoot]);
  let recovery;
  if (hasGitBinding) {
    recovery = (
      <WorkspaceRelocationRecovery
        key={key}
        serverId={serverId}
        workspaceId={workspaceId}
        workspaceRoot={workspaceRoot}
      />
    );
  } else if (client && supportsFolderReassignment) {
    recovery = (
      <WorkspaceFolderRecovery
        key={key}
        client={client}
        serverId={serverId}
        workspaceId={workspaceId}
        workspaceRoot={workspaceRoot}
      />
    );
  }
  return (
    <FileExplorerPane
      serverId={serverId}
      workspaceId={workspaceId}
      workspaceRoot={workspaceRoot}
      workspaceFolderRecovery={recovery}
      onOpenFile={onOpenFile}
      onOpenFileToSide={openTargetToSide ? onOpenFileToSide : undefined}
      onAddToChat={canAddToChat ? addFile : undefined}
    />
  );
}

export const filesPanelRegistration = definePanel("files", {
  component: FilesPanel,
  presentation: filesPanelPresentation,
});

const styles = StyleSheet.create((theme) => ({
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[4],
  },
}));
