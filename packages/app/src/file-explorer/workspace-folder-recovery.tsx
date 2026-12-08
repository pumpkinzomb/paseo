import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { useFetchQuery } from "@/data/query";
import { pickDirectory } from "@/desktop/pick-directory";
import { useIsLocalDaemon } from "@/hooks/use-is-local-daemon";

export function WorkspaceFolderRecovery({
  client,
  serverId,
  workspaceId,
  workspaceRoot,
}: {
  client: DaemonClient;
  serverId: string;
  workspaceId: string;
  workspaceRoot: string;
}) {
  const { t } = useTranslation();
  const isLocal = useIsLocalDaemon(serverId);
  const [history, setHistory] = useState<string[]>([]);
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
  const folder = history.at(-1);
  const suggestions = useFetchQuery({
    dataShape: "list",
    staleTimeMs: 0,
    queryKey: ["recover-workspace-folder", serverId, workspaceId, folder],
    enabled: folder !== undefined,
    retry: false,
    queryFn: async () => {
      const result = await client.getDirectorySuggestions({
        query: folder === "~" ? "~" : folder + (folder?.endsWith("/") ? "" : "/"),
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

  const choose = useCallback(
    async (nextFolder: () => Promise<string | null>) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setBusy(true);
      setError(null);
      try {
        const chosen = await nextFolder();
        if (!chosen || !mounted.current) return;
        await client.reassignWorkspaceFolder(workspaceId, workspaceRoot, chosen);
        if (mounted.current) setHistory([]);
      } catch (cause) {
        if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        inFlight.current = false;
        if (mounted.current) setBusy(false);
      }
    },
    [client, workspaceId, workspaceRoot],
  );
  const openPicker = useCallback(() => {
    if (isLocal) {
      void choose(() => pickDirectory(undefined, { createDirectory: false }));
      return;
    }
    setError(null);
    setHistory(["~"]);
  }, [choose, isLocal]);
  const enterFolder = useCallback((path: string) => {
    setError(null);
    setHistory((previous) => [...previous, path]);
  }, []);
  const goBack = useCallback(() => {
    setError(null);
    setHistory((previous) => previous.slice(0, -1));
  }, []);
  const confirmFolder = useCallback(
    () => void choose(async () => folder ?? null),
    [choose, folder],
  );

  let listing;
  if (suggestions.isPending) {
    listing = <Text style={styles.label}>{t("workspace.tabs.loading")}</Text>;
  } else if (suggestions.error) {
    listing = <Text style={styles.error}>{suggestions.error.message}</Text>;
  } else {
    listing = (
      <ScrollView style={styles.list} nestedScrollEnabled>
        {suggestions.data?.map((entry) => (
          <RecoveryFolderButton
            key={entry.path}
            path={entry.path}
            disabled={busy}
            onSelect={enterFolder}
          />
        ))}
      </ScrollView>
    );
  }

  return (
    <View style={[styles.form, !folder && styles.initialAction]}>
      {!folder ? (
        <Button variant="outline" size="sm" disabled={busy} onPress={openPicker}>
          {busy
            ? t("workspace.fileExplorer.folderRecovery.saving")
            : t("workspace.fileExplorer.folderRecovery.chooseAgain")}
        </Button>
      ) : (
        <>
          <Text style={styles.label}>{folder}</Text>
          {listing}
          <View style={styles.actions}>
            <Button variant="outline" size="sm" disabled={busy} onPress={goBack}>
              {t(history.length > 1 ? "common.actions.back" : "common.actions.cancel")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy || folder === "~"}
              onPress={confirmFolder}
            >
              {busy
                ? t("workspace.fileExplorer.folderRecovery.saving")
                : t("workspace.fileExplorer.folderRecovery.confirm")}
            </Button>
          </View>
        </>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

function RecoveryFolderButton({
  path,
  disabled,
  onSelect,
}: {
  path: string;
  disabled: boolean;
  onSelect: (path: string) => void;
}) {
  const handlePress = useCallback(() => onSelect(path), [onSelect, path]);
  return (
    <Button
      variant="ghost"
      size="sm"
      accessibilityLabel={path}
      disabled={disabled}
      onPress={handlePress}
    >
      {path}
    </Button>
  );
}

const styles = StyleSheet.create((theme) => ({
  form: { alignSelf: "stretch", gap: theme.spacing[2] },
  initialAction: { alignItems: "center" },
  list: { maxHeight: 220 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  label: { color: theme.colors.foreground },
  error: { color: theme.colors.destructive },
}));
