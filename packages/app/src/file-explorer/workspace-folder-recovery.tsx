import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, ScrollView, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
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
  const suggestions = useQuery({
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

  async function choose(nextFolder: () => Promise<string | null>) {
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
  }

  const label = t("workspace.fileExplorer.folderRecovery.chooseAgain");
  return (
    <View style={styles.form}>
      {!folder ? (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          style={styles.button}
          onPress={() => {
            if (isLocal) {
              void choose(() => pickDirectory(undefined, { createDirectory: false }));
            } else {
              setError(null);
              setHistory(["~"]);
            }
          }}
        >
          <Text style={styles.label}>
            {busy ? t("workspace.fileExplorer.folderRecovery.saving") : label}
          </Text>
        </Pressable>
      ) : (
        <>
          <Text style={styles.label}>{folder}</Text>
          {suggestions.isPending ? (
            <Text style={styles.label}>{t("workspace.tabs.loading")}</Text>
          ) : suggestions.error ? (
            <Text style={styles.error}>{suggestions.error.message}</Text>
          ) : (
            <ScrollView style={styles.list} nestedScrollEnabled>
              {suggestions.data?.map((entry) => (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={entry.path}
                  disabled={busy}
                  style={styles.button}
                  key={entry.path}
                  onPress={() => {
                    setError(null);
                    setHistory((previous) => [...previous, entry.path]);
                  }}
                >
                  <Text style={styles.label}>{entry.path}</Text>
                </Pressable>
              ))}
            </ScrollView>
          )}
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              style={styles.button}
              onPress={() => {
                setError(null);
                setHistory((previous) => previous.slice(0, -1));
              }}
            >
              <Text style={styles.label}>
                {t(history.length > 1 ? "common.actions.back" : "common.actions.cancel")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={busy || folder === "~"}
              style={styles.button}
              onPress={() => void choose(async () => folder)}
            >
              <Text style={styles.label}>
                {busy
                  ? t("workspace.fileExplorer.folderRecovery.saving")
                  : t("workspace.fileExplorer.folderRecovery.confirm")}
              </Text>
            </Pressable>
          </View>
        </>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  form: { alignSelf: "stretch", gap: theme.spacing[2] },
  list: { maxHeight: 220 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  button: {
    alignSelf: "flex-start",
    borderColor: theme.colors.border,
    borderWidth: theme.borderWidth[1],
    borderRadius: theme.borderRadius.full,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
  },
  label: { color: theme.colors.foreground },
  error: { color: theme.colors.destructive },
}));
