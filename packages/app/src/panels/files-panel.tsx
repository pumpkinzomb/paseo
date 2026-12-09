import { WorkspaceRelocationRecovery } from "@/file-explorer/workspace-relocation-recovery";
import {
  filesFolderConnectionKey,
  useFilesFolderConnections,
  type FilesFolderConnection,
} from "@/file-explorer/files-folder-connections";
import { WorkspaceFolderRecovery } from "@/file-explorer/workspace-folder-recovery";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { Text, View } from "react-native";
import Files from "lucide-react-native/icons/files";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useCallback, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { LazyFilePane } from "@/panels/file-panel";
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
  const { serverId, workspaceId } = usePaneContext();
  return <RoomFilesPanel key={JSON.stringify([serverId, workspaceId])} />;
}

function RoomFilesPanel() {
  const { t } = useTranslation();
  const { serverId, workspaceId, target, openPreferredTarget, openTargetToSide } = usePaneContext();
  const workspaceRoot = useWorkspaceDirectory(serverId, workspaceId);
  const key = workspaceRoot ? filesFolderConnectionKey(serverId, workspaceId, workspaceRoot) : null;
  const connection = useFilesFolderConnections((state) =>
    key ? state.connections[key] : undefined,
  );
  const setConnection = useFilesFolderConnections((state) => state.setConnection);
  const connectFiles = useCallback(
    (folder: FilesFolderConnection) => {
      if (key) setConnection(key, folder);
    },
    [key, setConnection],
  );
  const resetConnection = useCallback(() => {
    if (key) setConnection(key, null);
  }, [key, setConnection]);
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
  if (connection) {
    return <ConnectedFilesPanel key={key} folder={connection} onBack={resetConnection} />;
  }
  if (!workspaceRoot) {
    return (
      <View style={styles.centerState}>
        <Text>{t("panels.file.directoryMissing")}</Text>
      </View>
    );
  }
  let recovery;
  if (hasGitBinding) {
    recovery = (
      <WorkspaceRelocationRecovery
        key={key}
        serverId={serverId}
        workspaceId={workspaceId}
        workspaceRoot={workspaceRoot}
        onConnectFiles={connectFiles}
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

function ConnectedFilesPanel({
  folder,
  onBack,
}: {
  folder: FilesFolderConnection;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const [filePath, setFilePath] = useState<string | null>(null);
  const closeFile = useCallback(() => setFilePath(null), []);
  const location = useMemo(() => (filePath === null ? null : { path: filePath }), [filePath]);
  return (
    <View style={styles.connected}>
      <View style={styles.connectedHeader}>
        <Text numberOfLines={1} style={styles.connectedFolder}>
          {folder.label}: {folder.directory}
        </Text>
        <Button variant="ghost" size="sm" onPress={filePath ? closeFile : onBack}>
          {t(
            filePath
              ? "common.actions.back"
              : "workspace.fileExplorer.folderRecovery.relocation.resetFiles",
          )}
        </Button>
      </View>
      {location ? (
        <LazyFilePane
          serverId={folder.serverId}
          workspaceRoot={folder.directory}
          location={location}
          navigationRevision={0}
        />
      ) : (
        <FileExplorerPane
          serverId={folder.serverId}
          workspaceRoot={folder.directory}
          onOpenFile={setFilePath}
        />
      )}
    </View>
  );
}

export const filesPanelRegistration = definePanel("files", {
  component: FilesPanel,
  presentation: filesPanelPresentation,
});

const styles = StyleSheet.create((theme) => ({
  connected: { flex: 1, minHeight: 0 },
  connectedHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
  },
  connectedFolder: { flex: 1, color: theme.colors.foregroundMuted },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[4],
  },
}));
