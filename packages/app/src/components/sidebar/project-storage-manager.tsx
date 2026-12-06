import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useFetchQuery } from "@/data/query";
import { StyleSheet } from "react-native-unistyles";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { Button } from "@/components/ui/button";
import { SettingsGroup } from "@/components/settings/headings/settings-group";
import { getDesktopHost } from "@/desktop/host";
import { pickDirectory } from "@/desktop/pick-directory";
import { useIsLocalDaemon } from "@/hooks/use-is-local-daemon";
import { isProjectStoragePlacementActive } from "@/screens/new-workspace/storage-choice";
import { confirmDialog } from "@/utils/confirm-dialog";

type Client = Pick<DaemonClient, "manageProjectStorage"> &
  Partial<Pick<DaemonClient, "getDaemonConfig" | "patchDaemonConfig">>;
type Operation = Parameters<Client["manageProjectStorage"]>[1];
type Snapshot = NonNullable<Awaited<ReturnType<Client["manageProjectStorage"]>>["snapshot"]>;
type Location = Snapshot["locations"][number];

export function mayManageProjectStorage(permissions: readonly string[] | undefined) {
  return ["daemon.manage", "workspace.manage", "access.manage"].every((permission) =>
    permissions?.includes(permission),
  );
}

export function projectStorageRegistration(
  revision: number,
  worktreesRoot: string | null,
  releases: string | null,
): Extract<Operation, { kind: "register" }> | null {
  if (!worktreesRoot || !releases || worktreesRoot === releases) return null;
  return { kind: "register", revision, worktreesRoot, releases };
}

export function ProjectStorageManager({
  client,
  projectId,
  serverId,
  volumeRegistrationSupported = false,
}: {
  client: Client;
  projectId: string;
  serverId: string;
  volumeRegistrationSupported?: boolean;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const queryKey = useMemo(
    () => ["project-storage", serverId, projectId] as const,
    [serverId, projectId],
  );
  const [registrationEpoch, setRegistrationEpoch] = useState(0);
  const read = useFetchQuery({
    dataShape: "value",
    queryKey,
    queryFn: async () => {
      const result = await client.manageProjectStorage(projectId, { kind: "list" });
      if (!result.snapshot) throw Error(result.error ?? t("sidebar.storage.unavailable"));
      return result.snapshot;
    },
    retry: false,
    staleTimeMs: 10_000,
  });
  const mutation = useMutation({
    mutationFn: async (operation: Exclude<Operation, { kind: "list" }>) => {
      await queryClient.cancelQueries({ queryKey, exact: true });
      const result = await client.manageProjectStorage(projectId, operation);
      if (!result.snapshot) throw Error(result.error ?? t("sidebar.storage.unavailable"));
      return result.snapshot;
    },
    onSuccess: (snapshot, operation) => {
      queryClient.setQueryData(queryKey, snapshot);
      if (operation.kind === "register" || operation.kind === "registerVolume")
        setRegistrationEpoch((epoch) => epoch + 1);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey, exact: true }),
  });
  const snapshot = read.data;
  const save = mutation.mutate;
  const locked = mutation.isPending || read.isFetching;
  const prefer = useCallback(
    (locationId: string | null) => {
      if (snapshot && !locked) save({ kind: "prefer", revision: snapshot.revision, locationId });
    },
    [locked, save, snapshot],
  );
  const preferInternal = useCallback(() => prefer(null), [prefer]);
  const remove = useCallback(
    async (location: Location) => {
      if (!snapshot || locked) return;
      const approved = await confirmDialog({
        title: t("sidebar.storage.remove"),
        message: t("sidebar.storage.removeDescription", { mount: location.placement.mount }),
        confirmLabel: t("sidebar.storage.remove"),
        cancelLabel: t("common.cancel"),
      });
      if (approved) save({ kind: "remove", revision: snapshot.revision, locationId: location.id });
    },
    [locked, save, snapshot, t],
  );
  const refresh = read.refetch;
  const retry = useCallback(() => void refresh(), [refresh]);
  const error = mutation.error ?? read.error;
  return (
    <SettingsGroup title={t("sidebar.storage.manage")} testID="project-storage-management">
      <View style={styles.card}>
        {snapshot ? (
          <Text style={styles.detail}>
            {isProjectStoragePlacementActive(snapshot)
              ? t("sidebar.storage.active")
              : t("sidebar.storage.inactive")}
          </Text>
        ) : null}
        {snapshot ? (
          <View style={styles.card} testID="registered-project-storage">
            <Text accessibilityRole="header" style={styles.name}>
              {t("sidebar.storage.registeredLocations")}
            </Text>
            <StorageLocationList
              snapshot={snapshot}
              locked={locked}
              onPrefer={prefer}
              onRemove={remove}
            />
          </View>
        ) : null}
        {snapshot ? (
          <Button
            variant="outline"
            disabled={locked || snapshot.preferredLocationId === null}
            onPress={preferInternal}
          >
            {t("sidebar.storage.preferInternal")}
          </Button>
        ) : null}
        {snapshot && client.getDaemonConfig && client.patchDaemonConfig && (
          <AutomaticDependencyDonorSetting
            client={client}
            serverId={serverId}
            projectId={projectId}
          />
        )}
        {snapshot && (
          <LocationRegistrationForm
            key={registrationEpoch}
            serverId={serverId}
            snapshot={snapshot}
            locked={locked}
            volumeRegistrationSupported={volumeRegistrationSupported}
            save={save}
          />
        )}
        {error && (
          <Text accessibilityRole="alert" style={styles.detail}>
            {error.message}
          </Text>
        )}
        <Button variant="ghost" disabled={locked} onPress={retry}>
          {t("sidebar.storage.refresh")}
        </Button>
      </View>
    </SettingsGroup>
  );
}

function AutomaticDependencyDonorSetting({
  client,
  serverId,
  projectId,
}: {
  client: Client;
  serverId: string;
  projectId: string;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const queryKey = ["project-automatic-donor", serverId, projectId] as const;
  const query = useFetchQuery({
    dataShape: "value",
    queryKey,
    queryFn: async () => {
      const result = await client.getDaemonConfig!();
      return result.config.automaticProjectDependencyDonors
        ? { enabled: result.config.automaticProjectDependencyDonors[projectId] === true }
        : null;
    },
    retry: false,
    staleTimeMs: 10_000,
  });
  const mutation = useMutation({
    mutationFn: async (enabled: boolean) => {
      const result = await client.patchDaemonConfig!({
        automaticProjectDependencyDonors: { [projectId]: enabled },
      });
      if (result.config.automaticProjectDependencyDonors?.[projectId] !== enabled)
        throw Error(t("sidebar.storage.unavailable"));
      return { enabled };
    },
    onSuccess: (value) => queryClient.setQueryData(queryKey, value),
    onSettled: () => queryClient.invalidateQueries({ queryKey, exact: true }),
  });
  if (!query.data) return null;
  return (
    <View style={styles.card}>
      <Text style={styles.detail}>{t("sidebar.storage.automaticDependenciesDescription")}</Text>
      <Button
        variant="outline"
        disabled={query.isFetching || mutation.isPending}
        onPress={() => mutation.mutate(!query.data!.enabled)}
      >
        {t(
          query.data.enabled
            ? "sidebar.storage.disableAutomaticDependencies"
            : "sidebar.storage.enableAutomaticDependencies",
        )}
      </Button>
      {mutation.error && (
        <Text accessibilityRole="alert" style={styles.detail}>
          {mutation.error.message}
        </Text>
      )}
    </View>
  );
}

type Registration = Extract<Operation, { kind: "register" | "registerVolume" }>;

function LocationRegistrationForm({
  serverId,
  snapshot,
  locked,
  save,
  volumeRegistrationSupported,
}: {
  serverId: string;
  snapshot: Snapshot;
  locked: boolean;
  save(operation: Registration): void;
  volumeRegistrationSupported: boolean;
}) {
  const { t } = useTranslation();
  const local = useIsLocalDaemon(serverId);
  const canPick = local && typeof getDesktopHost()?.dialog?.open === "function";
  const [manual, setManual] = useState(false);
  const [mount, setMount] = useState<string | null>(null);
  const [worktreesRoot, setWorktreesRoot] = useState<string | null>(null);
  const [releases, setReleases] = useState<string | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const useVolume = volumeRegistrationSupported && !manual;
  const canChoose = canPick && !locked && !picking && snapshot.locations.length < 4;
  const choose = useCallback(
    async (target: "volume" | "worktrees" | "releases") => {
      if (!canChoose) return;
      setPicking(true);
      setPickError(null);
      try {
        const folder = await pickDirectory(undefined, { createDirectory: false });
        if (!folder) return;
        if (target === "volume") {
          if (!/^\/Volumes\/(?!\.{1,2}$)[^/]+$/.test(folder)) {
            setPickError(t("sidebar.storage.selectVolumeRoot"));
            return;
          }
          setMount(folder);
        } else {
          if (target === "worktrees") setWorktreesRoot(folder);
          else setReleases(folder);
        }
      } catch {
        setPickError(t("sidebar.storage.unavailable"));
      } finally {
        setPicking(false);
      }
    },
    [canChoose, t],
  );
  const chooseVolume = useCallback(() => void choose("volume"), [choose]);
  const chooseWorktrees = useCallback(() => void choose("worktrees"), [choose]);
  const chooseReleases = useCallback(() => void choose("releases"), [choose]);
  const switchMode = useCallback(() => {
    setPickError(null);
    setManual((current) => !current);
  }, []);
  const revision = snapshot.revision;
  const registration = useMemo<Registration | null>(() => {
    if (useVolume) return mount ? { kind: "registerVolume", revision, mount } : null;
    return projectStorageRegistration(revision, worktreesRoot, releases);
  }, [useVolume, mount, revision, worktreesRoot, releases]);
  const register = useCallback(() => {
    if (registration && canChoose) save(registration);
  }, [canChoose, registration, save]);
  if (!canPick) return <Text style={styles.detail}>{t("sidebar.storage.localPickerOnly")}</Text>;
  return (
    <View style={styles.card} testID="project-storage-registration">
      <Text accessibilityRole="header" style={styles.name}>
        {t("sidebar.storage.newLocation")}
      </Text>
      <Text style={styles.detail}>
        {t(
          useVolume ? "sidebar.storage.volumeRegistrationHint" : "sidebar.storage.registrationHint",
        )}
      </Text>
      <StorageRegistrationFields
        useVolume={useVolume}
        mount={mount}
        worktreesRoot={worktreesRoot}
        releases={releases}
        canChoose={canChoose}
        onChooseVolume={chooseVolume}
        onChooseWorktrees={chooseWorktrees}
        onChooseReleases={chooseReleases}
      />
      <Button disabled={!canChoose || !registration} onPress={register}>
        {t("sidebar.storage.register")}
      </Button>
      {volumeRegistrationSupported && (
        <Button variant="ghost" disabled={!canChoose} onPress={switchMode}>
          {t(useVolume ? "sidebar.storage.useCustomFolders" : "sidebar.storage.useDefaultFolders")}
        </Button>
      )}
      {pickError && (
        <Text accessibilityRole="alert" style={styles.detail}>
          {pickError}
        </Text>
      )}
    </View>
  );
}

function StorageRegistrationFields({
  useVolume,
  mount,
  worktreesRoot,
  releases,
  canChoose,
  onChooseVolume,
  onChooseWorktrees,
  onChooseReleases,
}: {
  useVolume: boolean;
  mount: string | null;
  worktreesRoot: string | null;
  releases: string | null;
  canChoose: boolean;
  onChooseVolume(): void;
  onChooseWorktrees(): void;
  onChooseReleases(): void;
}) {
  const { t } = useTranslation();
  const base = mount ? `${mount}/Paseo` : null;
  const previewWorktrees = useVolume ? base && `${base}/worktrees` : worktreesRoot;
  const previewReleases = useVolume ? base && `${base}/dependency-releases` : releases;
  const notSelected = t("sidebar.storage.noFolderSelected");
  return (
    <>
      <Button
        variant="outline"
        disabled={!canChoose}
        onPress={useVolume ? onChooseVolume : onChooseWorktrees}
      >
        {t(useVolume ? "sidebar.storage.chooseVolume" : "sidebar.storage.chooseWorktrees")}
      </Button>
      <Text selectable style={styles.detail}>
        {t("sidebar.storage.worktreePath", { path: previewWorktrees ?? notSelected })}
      </Text>
      {!useVolume && (
        <Button variant="outline" disabled={!canChoose} onPress={onChooseReleases}>
          {t("sidebar.storage.chooseReleases")}
        </Button>
      )}
      <Text selectable style={styles.detail}>
        {t("sidebar.storage.releasePath", { path: previewReleases ?? notSelected })}
      </Text>
    </>
  );
}

function StorageLocationList({
  snapshot,
  locked,
  onPrefer,
  onRemove,
}: {
  snapshot: Snapshot;
  locked: boolean;
  onPrefer(id: string): void;
  onRemove(location: Location): Promise<void>;
}) {
  const { t } = useTranslation();
  if (!snapshot.locations.length)
    return <Text style={styles.detail}>{t("sidebar.storage.noLocations")}</Text>;
  return snapshot.locations.map((location) => (
    <StorageLocationCard
      key={location.id}
      location={location}
      preferred={snapshot.preferredLocationId === location.id}
      locked={locked}
      onPrefer={onPrefer}
      onRemove={onRemove}
    />
  ));
}

function StorageLocationCard({
  location,
  preferred,
  locked,
  onPrefer,
  onRemove,
}: {
  location: Location;
  preferred: boolean;
  locked: boolean;
  onPrefer(id: string): void;
  onRemove(location: Location): Promise<void>;
}) {
  const { t } = useTranslation();
  const prefer = useCallback(() => onPrefer(location.id), [location.id, onPrefer]);
  const remove = useCallback(() => void onRemove(location), [location, onRemove]);
  return (
    <View style={styles.location} testID={`project-storage-location-${location.id}`}>
      <Text selectable style={styles.name}>
        {location.placement.mount}
      </Text>
      <Text style={styles.detail}>
        {t(`sidebar.storage.state.${location.state ?? "checking"}`)}
        {preferred ? ` · ${t("sidebar.storage.saved")}` : ""}
      </Text>
      <Text selectable style={styles.detail}>
        {t("sidebar.storage.worktreePath", { path: location.placement.worktreesRoot })}
      </Text>
      <Text selectable style={styles.detail}>
        {t("sidebar.storage.releasePath", { path: location.placement.releases })}
      </Text>
      <View style={styles.actions}>
        <Button variant="outline" disabled={locked || preferred} onPress={prefer}>
          {t("sidebar.storage.prefer")}
        </Button>
        <Button variant="ghost" disabled={locked} onPress={remove}>
          {t("sidebar.storage.remove")}
        </Button>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: { gap: theme.spacing[2], alignItems: "flex-start" },
  location: { gap: theme.spacing[1], paddingVertical: theme.spacing[2], width: "100%" },
  name: { color: theme.colors.foreground, fontWeight: "600" },
  detail: { color: theme.colors.foregroundMuted },
  actions: { gap: theme.spacing[2], flexDirection: "row", flexWrap: "wrap" },
}));
