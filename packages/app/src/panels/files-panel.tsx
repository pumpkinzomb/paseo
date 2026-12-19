import { useStableEvent } from "@/hooks/use-stable-event";
import { workspaceRef } from "@/workspace/ref";
import { WorkspaceRelocationRecovery } from "@/file-explorer/workspace-relocation-recovery";
import {
  filesFolderConnectionKey,
  filesFolderIdentity,
  savedFoldersForRoom,
  useFilesFolderConnections,
  type FilesFolderConnection,
} from "@/file-explorer/files-folder-connections";
import { resolveFilesWorkTarget, type FilesWorkTarget } from "@/file-explorer/files-work-target";
import { WorkspaceFolderRecovery } from "@/file-explorer/workspace-folder-recovery";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import Files from "lucide-react-native/icons/files";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { LazyFilePane } from "@/panels/file-panel";
import { useTranslation } from "react-i18next";
import invariant from "tiny-invariant";
import { createLazyPanel } from "@/panels/lazy-panel";
import { defaultChangesState } from "@/panels/changes/state";
import { FileExplorerPane } from "@/components/file-explorer-pane";
import { usePaneContext } from "@/panels/pane-context";
import { definePanel, type PanelPresentation } from "@/panels/panel-registry";
import { useAddFileToChat } from "@/panels/use-add-file-to-chat";
import { useWorkspace, useWorkspaceDirectory } from "@/stores/session-store-hooks";

const LazyChangesSurface = createLazyPanel(
  async () => (await import("@/git/diff-pane")).ChangesSurface,
  <ActivityIndicator />,
);

const EMPTY_FOLDERS: readonly FilesFolderConnection[] = [];

const ThemedFiles = withUnistyles(Files);
const filesPanelPresentation = {
  label: (t) => t("panels.files.label"),
  subtitle: (t) => t("panels.files.subtitle"),
  tooltip: (t) => t("panels.files.tooltip"),
  icon: ThemedFiles,
} satisfies PanelPresentation;

function FilesPanel() {
  const { workspace } = usePaneContext();
  const { serverId, workspaceId } = workspace;
  return <RoomFilesPanel key={JSON.stringify([serverId, workspaceId])} />;
}

function RoomFilesPanel() {
  const { t } = useTranslation();
  const { workspace, target, openPreferredTarget, openTargetToSide } = usePaneContext();
  const { serverId, workspaceId } = workspace;
  const workspaceRoot = useWorkspaceDirectory(serverId, workspaceId);
  const key = workspaceRoot ? filesFolderConnectionKey(serverId, workspaceId, workspaceRoot) : null;
  const connection = useFilesFolderConnections((state) =>
    key ? state.connections[key] : undefined,
  );
  const folders = useFilesFolderConnections((state) =>
    key ? savedFoldersForRoom(state, key) : EMPTY_FOLDERS,
  );
  const setConnection = useFilesFolderConnections((state) => state.setConnection);
  const disconnectFolder = useFilesFolderConnections((state) => state.disconnectFolder);
  const connectFiles = useCallback(
    (folder: FilesFolderConnection) => {
      if (key) setConnection(key, folder);
    },
    [key, setConnection],
  );
  const resetConnection = useCallback(() => {
    if (key) setConnection(key, null);
  }, [key, setConnection]);
  const workspaceRecord = useWorkspace(serverId, workspaceId);
  const hasGitBinding =
    workspaceRecord?.projectKind === "git" || workspaceRecord?.workspaceKind === "worktree";
  const client = useHostRuntimeClient(serverId);
  const supportsFolderReassignment = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.workspaceFolderReassign === true,
  );
  const { addFile, prepareFolderTask, canAddToChat } = useAddFileToChat({ serverId, workspaceId });
  invariant(target.kind === "files", "FilesPanel requires files target");
  const onOpenFile = useCallback(
    (path: string) => openPreferredTarget({ kind: "file", path }, "explorerFiles"),
    [openPreferredTarget],
  );
  const onOpenFileToSide = useCallback(
    (path: string) => openTargetToSide?.({ kind: "file", path }),
    [openTargetToSide],
  );
  const prepareCurrentTask = useCallback(
    (task: FilesWorkTarget, mode: "read" | "edit") => {
      const current = key ? useFilesFolderConnections.getState().connections[key] : null;
      return Boolean(
        current &&
        connection &&
        filesFolderIdentity(current) === filesFolderIdentity(connection) &&
        prepareFolderTask(task, mode),
      );
    },
    [key, connection, prepareFolderTask],
  );
  const disconnectCurrent = useCallback(() => {
    if (key && connection) disconnectFolder(key, connection);
  }, [key, connection, disconnectFolder]);
  if (!workspaceRoot) {
    return (
      <View style={styles.centerState}>
        <Text>{t("panels.file.directoryMissing")}</Text>
      </View>
    );
  }
  const folderControls = (
    <View style={styles.targetControls}>
      {folders.length > 0 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          {folders.map((folder) => (
            <FolderButton
              key={filesFolderIdentity(folder)}
              folder={folder}
              connection={connection}
              connectFiles={connectFiles}
            />
          ))}
        </ScrollView>
      ) : null}
      <WorkspaceRelocationRecovery
        serverId={serverId}
        workspaceId={workspaceId}
        workspaceRoot={workspaceRoot}
        onConnectFiles={connectFiles}
        connectOnly
      />
    </View>
  );
  if (connection) {
    return (
      <ConnectedFilesPanel
        key={filesFolderIdentity(connection)}
        folder={connection}
        onBack={resetConnection}
        prepareTask={canAddToChat ? prepareCurrentTask : undefined}
        onDisconnect={disconnectCurrent}
      >
        {folderControls}
      </ConnectedFilesPanel>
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
    <View style={styles.connected}>
      {folderControls}
      <FileExplorerPane
        serverId={serverId}
        workspace={workspace}
        workspaceRoot={workspaceRoot}
        workspaceFolderRecovery={recovery}
        onOpenFile={onOpenFile}
        onOpenFileToSide={openTargetToSide ? onOpenFileToSide : undefined}
        onAddToChat={canAddToChat ? addFile : undefined}
      />
    </View>
  );
}

function ConnectedFilesPanel({
  folder,
  onBack,
  children,
  onDisconnect,
  prepareTask,
}: {
  folder: FilesFolderConnection;
  onBack: () => void;
  children: ReactNode;
  onDisconnect: () => void;
  prepareTask?: (target: FilesWorkTarget, mode: "read" | "edit") => boolean;
}) {
  const { t } = useTranslation();
  const { workspace: room } = usePaneContext();
  const folderRef = workspaceRef(
    folder.serverId,
    JSON.stringify(["folder", room.key, folder.directory]),
  );
  const [filePath, setFilePath] = useState<string | null>(null);
  const client = useHostRuntimeClient(folder.serverId);
  const [taskStatus, setTaskStatus] = useState<"loading" | "unresolved" | "noDraft" | null>(null);
  const [showGit, setShowGit] = useState(false);
  const [gitState, setGitState] = useState(defaultChangesState);
  const [gitTarget, setGitTarget] = useState<FilesWorkTarget | null>(null);
  const lookupTarget = () =>
    client
      ? resolveFilesWorkTarget({
          serverId: folder.serverId,
          directory: folder.directory,
          fetchPage: (cursor) => client.fetchWorkspaces({ page: { limit: 200, cursor } }),
        })
      : Promise.resolve(null);
  const toggleGit = async () => {
    if (showGit) {
      setShowGit(false);
      return;
    }
    if (!client || taskStatus === "loading") return;
    setTaskStatus("loading");
    try {
      const target = await lookupTarget();
      // Git actions are addressed by host and directory. When the
      // workspace also exists, bind its Git view and history to that ID.
      setGitTarget(target);
      setShowGit(true);
      setTaskStatus(null);
    } catch {
      setTaskStatus("unresolved");
    }
  };
  const prepare = async (mode: "read" | "edit") => {
    if (!client || !prepareTask || taskStatus === "loading") return;
    setTaskStatus("loading");
    try {
      const target = await lookupTarget();
      if (!target) setTaskStatus("unresolved");
      else setTaskStatus(prepareTask(target, mode) ? null : "noDraft");
    } catch {
      setTaskStatus("unresolved");
    }
  };
  const closeFile = useCallback(() => setFilePath(null), []);
  const location = useMemo(() => (filePath === null ? null : { path: filePath }), [filePath]);
  const handleToggleGit = useStableEvent(() => void toggleGit());
  const prepareRead = useStableEvent(() => void prepare("read"));
  const prepareEdit = useStableEvent(() => void prepare("edit"));
  function renderContent() {
    if (location)
      return (
        <LazyFilePane
          serverId={folder.serverId}
          workspaceRoot={folder.directory}
          location={location}
          navigationRevision={0}
        />
      );
    if (showGit)
      return (
        <LazyChangesSurface
          workspace={gitTarget ? workspaceRef(folder.serverId, gitTarget.workspaceId) : folderRef}
          cwd={folder.directory}
          onOpenFile={setFilePath}
          state={gitState}
          onStateChange={setGitState}
        />
      );
    return (
      <FileExplorerPane
        serverId={folder.serverId}
        workspace={folderRef}
        workspaceRoot={folder.directory}
        onOpenFile={setFilePath}
      />
    );
  }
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
        {!filePath ? (
          <Button variant="ghost" size="sm" onPress={onDisconnect}>
            {t("workspace.fileExplorer.folderRecovery.relocation.disconnectFiles")}
          </Button>
        ) : null}
      </View>
      {!filePath ? children : null}
      {!filePath ? (
        <View style={styles.targetControls}>
          <View style={styles.taskActions}>
            <Button
              variant="ghost"
              size="sm"
              disabled={!client || taskStatus === "loading"}
              onPress={handleToggleGit}
            >
              {t(showGit ? "panels.files.label" : "panels.diff.changesLabel")}
            </Button>
            {prepareTask ? (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!client || taskStatus === "loading"}
                  onPress={prepareRead}
                >
                  {t("workspace.fileExplorer.folderRecovery.relocation.readWithLead")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!client || taskStatus === "loading"}
                  onPress={prepareEdit}
                >
                  {t("workspace.fileExplorer.folderRecovery.relocation.editWithLead")}
                </Button>
              </>
            ) : null}
          </View>
          {taskStatus === "unresolved" || taskStatus === "noDraft" ? (
            <Text accessibilityRole="alert" style={styles.connectedFolder}>
              {t(`workspace.fileExplorer.folderRecovery.relocation.${taskStatus}`)}
            </Text>
          ) : null}
        </View>
      ) : null}
      {renderContent()}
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
  taskActions: { flexDirection: "row", flexWrap: "wrap" },
  targetControls: { paddingHorizontal: theme.spacing[2], gap: theme.spacing[1] },
  connectedFolder: { flex: 1, color: theme.colors.foregroundMuted },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[4],
  },
}));

function FolderButton({
  folder,
  connection,
  connectFiles,
}: {
  folder: FilesFolderConnection;
  connection: FilesFolderConnection | null | undefined;
  connectFiles: (folder: FilesFolderConnection) => void;
}) {
  const selectFolder = useCallback(() => connectFiles(folder), [connectFiles, folder]);
  return (
    <Button
      key={filesFolderIdentity(folder)}
      variant={
        connection && filesFolderIdentity(connection) === filesFolderIdentity(folder)
          ? "outline"
          : "ghost"
      }
      size="sm"
      accessibilityLabel={`${folder.label}: ${folder.directory}`}
      onPress={selectFolder}
    >
      {folder.directory.split(/[\\/]/u).findLast(Boolean) ?? folder.label}
    </Button>
  );
}
