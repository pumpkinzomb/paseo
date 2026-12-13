import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { randomUUID } from "expo-crypto";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { useFetchQuery } from "@/data/query";
import { pickDirectory } from "@/desktop/pick-directory";
import { useIsLocalDaemon } from "@/hooks/use-is-local-daemon";
import {
  getHostRuntimeStore,
  isHostRuntimeConnected,
  useHostRuntimeConnectionStatuses,
  useHosts,
} from "@/runtime/host-runtime";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { normalizeWorkspaceDescriptor, useSessionStore } from "@/stores/session-store";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import {
  inspectWorkspaceRecoveryFolder,
  openWorkspaceRecoveryTarget,
} from "./workspace-relocation-host";
import { previewWorkspaceRecovery } from "./workspace-relocation-operation";
import type { FilesFolderConnection } from "./files-folder-connections";
import type {
  WorkspaceRecoveryPlan,
  WorkspaceRecoverySource,
} from "./workspace-relocation-preflight";

type VerifiedTarget = Extract<Awaited<ReturnType<typeof previewWorkspaceRecovery>>, { ok: true }>;
interface TargetHost {
  serverId: string;
  label: string;
}
type TargetResult = Awaited<ReturnType<typeof openWorkspaceRecoveryTarget>>;
type Action = WorkspaceRecoveryPlan["action"] | "connect-files";

function getConnectedClient(id: string) {
  const snapshot = getHostRuntimeStore().getSnapshot(id);
  return isHostRuntimeConnected(snapshot) ? (snapshot?.client ?? null) : null;
}

function showRecoveredWorkspace(id: string, result: TargetResult) {
  if ("workspace" in result && result.workspace) {
    getHostRuntimeStore().acceptWorkspaceSnapshots(id, [
      normalizeWorkspaceDescriptor(result.workspace),
    ]);
  }
  navigateToWorkspace({ serverId: id, workspaceId: result.workspaceId });
}

export function WorkspaceRelocationRecovery({
  serverId,
  workspaceId,
  workspaceRoot,
  onConnectFiles,
  connectOnly = false,
}: {
  serverId: string;
  workspaceId: string;
  workspaceRoot: string;
  onConnectFiles: (folder: FilesFolderConnection) => void;
  connectOnly?: boolean;
}) {
  const hosts = useHosts();
  const ids = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const statuses = useHostRuntimeConnectionStatuses(ids);
  const connected = useMemo(
    () => hosts.filter((host) => statuses.get(host.serverId) === "online"),
    [hosts, statuses],
  );
  const readSource = useCallback(() => {
    const workspace = selectWorkspace(useSessionStore.getState(), serverId, workspaceId);
    if (!workspace || workspace.workspaceDirectory !== workspaceRoot) return null;
    return {
      serverId,
      workspaceId,
      projectKey: workspace.project?.projectKey ?? "",
      directory: workspace.workspaceDirectory,
      branch:
        workspace.gitRuntime?.currentBranch ?? workspace.project?.checkout.currentBranch ?? null,
    };
  }, [serverId, workspaceId, workspaceRoot]);
  return (
    <WorkspaceRelocationRecoveryView
      oldFolder={workspaceRoot}
      hosts={connected}
      readSource={readSource}
      getClient={getConnectedClient}
      onConnectFiles={onConnectFiles}
      onOpen={showRecoveredWorkspace}
      connectOnly={connectOnly}
    />
  );
}

function recoveryError(error: string | null) {
  switch (error) {
    case "different-checkout":
    case "repository-unverified":
    case "not-a-checkout":
      return "workspace.fileExplorer.folderRecovery.relocation.wrongGit";
    case "not-a-plain-folder":
      return "workspace.fileExplorer.folderRecovery.relocation.notPlain";
    case "workspace-recovery-multiple-target-rooms":
      return "workspace.fileExplorer.folderRecovery.relocation.ambiguous";
    default:
      return "workspace.fileExplorer.folderRecovery.relocation.unavailable";
  }
}

export function WorkspaceRelocationRecoveryView({
  oldFolder,
  hosts,
  readSource,
  getClient,
  onConnectFiles,
  onOpen,
  connectOnly = false,
}: {
  oldFolder: string;
  hosts: readonly TargetHost[];
  readSource: () => WorkspaceRecoverySource | null;
  getClient: (id: string) => DaemonClient | null;
  onConnectFiles: (folder: FilesFolderConnection) => void;
  onOpen: (id: string, result: TargetResult) => void;
  connectOnly?: boolean;
}) {
  const { t } = useTranslation();
  const [showHosts, setShowHosts] = useState(false);
  const [target, setTarget] = useState<TargetHost | null>(null);
  const [review, setReview] = useState<VerifiedTarget | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(async (operation: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await operation();
    } catch (failure) {
      if (mounted.current)
        setError(
          failure instanceof Error ? failure.message : "workspace-recovery-target-unavailable",
        );
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }, []);

  const reviewFolder = useCallback(
    (directory: string, action: Action) => {
      if (!target) return;
      if (action === "connect-files") {
        if (!getClient(target.serverId)) {
          setError("workspace-recovery-target-unavailable");
          return;
        }
        onConnectFiles({ serverId: target.serverId, directory, label: target.label });
        if (connectOnly) {
          setTarget(null);
          setShowHosts(false);
        }
        return;
      }
      void run(async () => {
        const source = readSource();
        if (!source) throw new Error("workspace-recovery-source-changed");
        const idempotencyKey = randomUUID();
        const preview = await previewWorkspaceRecovery({
          source,
          target: { serverId: target.serverId, directory },
          action,
          runtime: {
            inspect(id, path) {
              const remote = getClient(id);
              return remote
                ? inspectWorkspaceRecoveryFolder(id, path, remote)
                : Promise.resolve(null);
            },
            readSource: () => (mounted.current ? readSource() : null),
            async openTarget(plan) {
              const remote = getClient(plan.serverId);
              if (!remote) throw new Error("workspace-recovery-target-unavailable");
              const result = await openWorkspaceRecoveryTarget({
                plan,
                client: remote,
                clientServerId: target.serverId,
                idempotencyKey,
              });
              if (mounted.current) onOpen(plan.serverId, result);
              return result;
            },
          },
        });
        if (!mounted.current) return;
        if (preview.ok) setReview(preview);
        else setError(preview.reason);
      });
    },
    [connectOnly, getClient, onConnectFiles, onOpen, readSource, run, target],
  );
  const show = useCallback(() => setShowHosts(true), []);
  const hide = useCallback(() => setShowHosts(false), []);
  const chooseHost = useCallback(
    (id: string) => {
      setError(null);
      setTarget(hosts.find((host) => host.serverId === id) ?? null);
    },
    [hosts],
  );
  const resetHost = useCallback(() => {
    setTarget(null);
    setReview(null);
    setError(null);
  }, []);
  const cancelReview = useCallback(() => {
    setReview(null);
    setError(null);
  }, []);
  const openWorkspace = useCallback(() => {
    if (review)
      void run(async () => {
        await review.openWorkspace();
      });
  }, [review, run]);

  if (!showHosts)
    return (
      <Button variant="outline" size="sm" onPress={show}>
        {t(
          connectOnly
            ? "workspace.fileExplorer.folderRecovery.relocation.connectFiles"
            : "workspace.fileExplorer.folderRecovery.chooseAgain",
        )}
      </Button>
    );
  if (!target)
    return (
      <View style={styles.form}>
        <Text style={styles.label}>
          {t("workspace.fileExplorer.folderRecovery.relocation.chooseHost")}
        </Text>
        {!hosts.length && (
          <Text style={styles.error}>
            {t("workspace.fileExplorer.folderRecovery.relocation.noHosts")}
          </Text>
        )}
        {hosts.map((host) => (
          <RecoveryChoice
            key={host.serverId}
            value={host.serverId}
            title={host.label}
            onSelect={chooseHost}
          />
        ))}
        <Button variant="ghost" size="sm" onPress={hide}>
          {t("common.actions.cancel")}
        </Button>
      </View>
    );
  const disconnected = !hosts.some((host) => host.serverId === target.serverId);
  const disabled = busy || disconnected;
  return (
    <View style={styles.form}>
      {review ? (
        <RecoveryPreview
          target={target}
          review={review}
          disabled={disabled}
          busy={busy}
          onBack={cancelReview}
          onOpenWorkspace={openWorkspace}
        />
      ) : (
        <RecoveryTargetSelector
          key={target.serverId}
          target={target}
          oldFolder={oldFolder}
          disabled={disabled}
          getClient={getClient}
          onPick={reviewFolder}
          connectOnly={connectOnly}
        />
      )}
      <Button variant="ghost" size="sm" disabled={busy} onPress={resetHost}>
        {t("workspace.fileExplorer.folderRecovery.relocation.changeHost")}
      </Button>
      {(error || disconnected) && <Text style={styles.error}>{t(recoveryError(error))}</Text>}
    </View>
  );
}

function RecoveryChoice({
  title,
  value,
  onSelect,
  disabled,
}: {
  title: string;
  value: string;
  onSelect: (value: string) => void;
  disabled?: boolean;
}) {
  const select = useCallback(() => onSelect(value), [onSelect, value]);
  return (
    <Button variant="outline" size="sm" disabled={disabled} onPress={select}>
      {title}
    </Button>
  );
}

function RecoveryPreview({
  target,
  review,
  disabled,
  busy,
  onBack,
  onOpenWorkspace,
}: {
  target: TargetHost;
  review: VerifiedTarget;
  disabled: boolean;
  busy: boolean;
  onBack: () => void;
  onOpenWorkspace: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <Text style={styles.label}>
        {target.label}: {review.plan.directory}
      </Text>
      {review.plan.localGitFallback && (
        <Text style={styles.label}>
          {t("workspace.fileExplorer.folderRecovery.relocation.localGitChecked", {
            branch: review.plan.localGitFallback.branch,
          })}
        </Text>
      )}
      <Button variant="ghost" size="sm" disabled={disabled} onPress={onOpenWorkspace}>
        {t("workspace.fileExplorer.folderRecovery.relocation.openTarget")}
      </Button>
      <Button variant="ghost" size="sm" disabled={busy} onPress={onBack}>
        {t("common.actions.back")}
      </Button>
    </>
  );
}

function RecoveryTargetSelector({
  oldFolder,
  target,
  disabled,
  getClient,
  onPick,
  connectOnly = false,
}: {
  oldFolder: string;
  target: TargetHost;
  disabled: boolean;
  getClient: (id: string) => DaemonClient | null;
  onPick: (folder: string, action: Action) => void;
  connectOnly?: boolean;
}) {
  const { t } = useTranslation();
  const [action, setAction] = useState<Action>("connect-files");
  const [picking, setPicking] = useState(false);
  const [pickerFailed, setPickerFailed] = useState(false);
  const useNativePicker = useIsLocalDaemon(target.serverId);
  const pick = useCallback((folder: string) => onPick(folder, action), [action, onPick]);
  const pickOld = useCallback(() => pick(oldFolder), [oldFolder, pick]);
  const chooseFiles = useCallback(() => setAction("connect-files"), []);
  const chooseGit = useCallback(() => setAction("reconnect-git"), []);
  const choosePlain = useCallback(() => setAction("open-separate-directory"), []);
  const browse = useCallback(async () => {
    if (picking) return;
    setPicking(true);
    setPickerFailed(false);
    try {
      const folder = await pickDirectory(undefined, {
        createDirectory: action !== "reconnect-git",
      });
      if (folder) pick(folder);
    } catch {
      setPickerFailed(true);
    } finally {
      setPicking(false);
    }
  }, [action, pick, picking]);
  const locked = disabled || picking;
  return (
    <>
      <Text style={styles.label}>{target.label}</Text>
      {connectOnly ? null : action === "connect-files" ? (
        <Button variant="ghost" size="sm" disabled={locked} onPress={chooseGit}>
          {t("workspace.fileExplorer.folderRecovery.relocation.openTarget")}
        </Button>
      ) : (
        <>
          <Button variant="ghost" size="sm" disabled={locked} onPress={chooseFiles}>
            {t("workspace.fileExplorer.folderRecovery.relocation.connectFiles")}
          </Button>
          <View style={styles.actions}>
            <Button
              variant={action === "reconnect-git" ? "outline" : "ghost"}
              size="sm"
              disabled={locked}
              onPress={chooseGit}
            >
              {t("workspace.fileExplorer.folderRecovery.relocation.git")}
            </Button>
            <Button
              variant={action === "open-separate-directory" ? "outline" : "ghost"}
              size="sm"
              disabled={locked}
              onPress={choosePlain}
            >
              {t("workspace.fileExplorer.folderRecovery.relocation.plain")}
            </Button>
          </View>
        </>
      )}
      {!connectOnly && action !== "open-separate-directory" && (
        <Button variant="outline" size="sm" disabled={locked} onPress={pickOld}>
          {t("workspace.fileExplorer.folderRecovery.relocation.checkOldPath")}
        </Button>
      )}
      {useNativePicker ? (
        <Button variant="outline" size="sm" disabled={locked} onPress={browse}>
          {t("workspace.fileExplorer.folderRecovery.relocation.browse")}
        </Button>
      ) : (
        <RemoteFolderBrowser
          serverId={target.serverId}
          disabled={locked}
          getClient={getClient}
          onPick={pick}
          connectFiles={action === "connect-files"}
        />
      )}
      {pickerFailed && (
        <Text style={styles.error}>
          {t("workspace.fileExplorer.folderRecovery.relocation.unavailable")}
        </Text>
      )}
    </>
  );
}

function RemoteFolderBrowser({
  serverId,
  disabled,
  getClient,
  onPick,
  connectFiles,
}: {
  serverId: string;
  disabled: boolean;
  getClient: (id: string) => DaemonClient | null;
  onPick: (folder: string) => void;
  connectFiles: boolean;
}) {
  const { t } = useTranslation();
  const [folders, setFolders] = useState<string[]>(["~"]);
  const folder = folders.at(-1) ?? "~";
  const suggestions = useFetchQuery({
    dataShape: "list",
    staleTimeMs: 0,
    queryKey: ["relocate-workspace-folder", serverId, folder],
    enabled: !disabled,
    retry: false,
    queryFn: async () => {
      const client = getClient(serverId);
      if (!client) throw new Error("workspace-recovery-target-unavailable");
      const result = await client.getDirectorySuggestions({
        query: folder === "~" || folder.endsWith("/") ? folder : folder + "/",
        includeDirectories: true,
        includeFiles: false,
        limit: 100,
      });
      if (result.error) throw new Error(result.error);
      return (
        result.entries?.filter((entry) => entry.kind === "directory" && entry.path !== folder) ?? []
      );
    },
  });
  const startRoot = useCallback(() => setFolders(["/"]), []);
  const startHome = useCallback(() => setFolders(["~"]), []);
  const enter = useCallback((next: string) => setFolders((previous) => [...previous, next]), []);
  const back = useCallback(() => setFolders((previous) => previous.slice(0, -1)), []);
  const confirm = useCallback(() => onPick(folder), [onPick, folder]);
  let listing;
  if (suggestions.isPending)
    listing = <Text style={styles.label}>{t("workspace.tabs.loading")}</Text>;
  else if (suggestions.error)
    listing = (
      <Text style={styles.error}>
        {t("workspace.fileExplorer.folderRecovery.relocation.unavailable")}
      </Text>
    );
  else
    listing = (
      <ScrollView style={styles.list} nestedScrollEnabled>
        {suggestions.data?.map((entry) => (
          <RecoveryChoice
            key={entry.path}
            title={entry.path}
            value={entry.path}
            onSelect={enter}
            disabled={disabled}
          />
        ))}
      </ScrollView>
    );
  return (
    <>
      <View style={styles.actions}>
        <Button variant="outline" size="sm" disabled={disabled} onPress={startRoot}>
          {t("workspace.fileExplorer.folderRecovery.relocation.root")}
        </Button>
        <Button variant="outline" size="sm" disabled={disabled} onPress={startHome}>
          {t("workspace.fileExplorer.folderRecovery.relocation.home")}
        </Button>
      </View>
      <Text style={styles.label}>{folder}</Text>
      {listing}
      <View style={styles.actions}>
        <Button variant="ghost" size="sm" disabled={disabled || folders.length < 2} onPress={back}>
          {t("common.actions.back")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={disabled || folder === "~" || folder === "/"}
          onPress={confirm}
        >
          {t(
            connectFiles
              ? "workspace.fileExplorer.folderRecovery.confirm"
              : "workspace.fileExplorer.folderRecovery.relocation.checkFolder",
          )}
        </Button>
      </View>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  form: { alignSelf: "stretch", gap: theme.spacing[2] },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  list: { maxHeight: 220 },
  label: { color: theme.colors.foreground },
  error: { color: theme.colors.destructive },
}));
