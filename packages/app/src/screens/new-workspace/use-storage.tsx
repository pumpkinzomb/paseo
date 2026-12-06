import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { mayManageProjectStorage } from "@/components/sidebar/project-storage-manager";
import { Button } from "@/components/ui/button";
import { useFetchQuery } from "@/data/query";
import { useIsLocalDaemon } from "@/hooks/use-is-local-daemon";
import { getHostProjectId, type HostProjectListItem } from "@/projects/host-projects";
import { useHostFeature } from "@/runtime/host-features";
import { describeNewWorkspaceStorage, workspaceStorageOverride } from "./storage-choice";

type SelectedStorage = ReturnType<typeof describeNewWorkspaceStorage>;

function storageLabel(selected: SelectedStorage, internal: boolean, active: boolean) {
  if (internal)
    return active ? "newWorkspace.storage.internal" : "newWorkspace.storage.unavailable";
  if (!selected) return null;
  if (!selected.active) return "newWorkspace.storage.saved";
  return selected.connected
    ? "newWorkspace.storage.preferred"
    : "newWorkspace.storage.disconnected";
}

function StorageChoiceField({
  selected,
  internal,
  active,
  disabled,
  onToggle,
}: {
  selected: SelectedStorage;
  internal: boolean;
  active: boolean;
  disabled: boolean;
  onToggle(): void;
}) {
  const { t } = useTranslation();
  const label = storageLabel(selected, internal, active);
  if (!label) return null;
  const button = internal ? "newWorkspace.storage.useDefault" : "newWorkspace.storage.useInternal";
  return (
    <View style={styles.storageChoice}>
      <Text selectable style={styles.storageChoiceText}>
        {t(label, { path: selected?.preferredRoot })}
      </Text>
      {active || internal ? (
        <Button variant="outline" disabled={disabled} onPress={onToggle}>
          {t(button)}
        </Button>
      ) : null}
    </View>
  );
}

interface Input {
  selectedProject: HostProjectListItem | null;
  serverId: string;
  draftId: string;
  client: Pick<DaemonClient, "getLastServerInfoMessage" | "manageProjectStorage"> | null;
  isConnected: boolean;
  effectiveIsolation: "local" | "worktree";
  forkDraftSetup: unknown;
  disabled: boolean;
}

export function useNewWorkspaceStorage({
  selectedProject,
  serverId,
  draftId,
  client,
  isConnected,
  effectiveIsolation,
  forkDraftSetup,
  disabled,
}: Input) {
  const { t } = useTranslation();
  const storageSupported = useHostFeature(serverId, "projectStorageManagementRpc");
  const localHost = useIsLocalDaemon(serverId);
  const projectId = selectedProject ? getHostProjectId(selectedProject, serverId) : null;
  const enabled = Boolean(
    projectId &&
    storageSupported &&
    localHost &&
    isConnected &&
    mayManageProjectStorage(client?.getLastServerInfoMessage()?.permissions) &&
    effectiveIsolation === "worktree" &&
    !forkDraftSetup,
  );
  const query = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 10_000,
    queryKey: ["project-storage", serverId, projectId] as const,
    enabled,
    retry: false,
    queryFn: async () => {
      if (!client || !projectId) throw new Error(t("newWorkspace.storage.unavailable"));
      const result = await client.manageProjectStorage(projectId, { kind: "list" });
      if (result.error || !result.snapshot)
        throw new Error(result.error ?? t("newWorkspace.storage.unavailable"));
      return result.snapshot;
    },
  });
  const selected = enabled && !query.isError ? describeNewWorkspaceStorage(query.data) : null;
  const scope = projectId ? JSON.stringify([serverId, projectId, draftId]) : null;
  const [internalScope, setInternalScope] = useState<string | null>(null);
  const internal = internalScope !== null && internalScope === scope;
  const active = selected?.active === true;
  const toggle = useCallback(() => setInternalScope(internal ? null : scope), [internal, scope]);
  const getStorageOverride = useCallback(
    (worktree: boolean) => {
      if (worktree && internal && !active) throw new Error(t("newWorkspace.storage.unavailable"));
      return workspaceStorageOverride({ worktree, eligible: active, scope, internalScope });
    },
    [active, internal, internalScope, scope, t],
  );
  const storageField = (
    <StorageChoiceField
      selected={selected}
      internal={internal && effectiveIsolation === "worktree"}
      active={active}
      disabled={disabled}
      onToggle={toggle}
    />
  );
  return { getStorageOverride, storageField };
}

const styles = StyleSheet.create((theme) => ({
  storageChoice: { gap: theme.spacing[1], alignItems: "flex-start", maxWidth: 320 },
  storageChoiceText: { color: theme.colors.foregroundMuted },
}));
