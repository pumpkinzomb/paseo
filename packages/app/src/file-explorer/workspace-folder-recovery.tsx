import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text, TextInput, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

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
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState("");
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const pathValue = path.trim();
  useEffect(() => {
    const timer = setTimeout(() => setQuery(pathValue), 250);
    return () => clearTimeout(timer);
  }, [pathValue]);
  const suggestions = useQuery({
    queryKey: ["recover-workspace-folder", serverId, workspaceId, query],
    enabled: open && query.length > 0 && !saving,
    retry: false,
    queryFn: async () => {
      const result = await client.getDirectorySuggestions({
        query,
        includeDirectories: true,
        includeFiles: false,
        limit: 4,
      });
      return result.entries?.filter((entry) => entry.kind === "directory") ?? [];
    },
  });

  async function save() {
    if (!pathValue || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      await client.reassignWorkspaceFolder(workspaceId, workspaceRoot, pathValue);
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <Pressable accessibilityRole="button" style={styles.button} onPress={() => setOpen(true)}>
        <Text style={styles.label}>{t("workspace.fileExplorer.folderRecovery.chooseAgain")}</Text>
      </Pressable>
    );
  }

  return (
    <View style={styles.form}>
      <TextInput
        accessibilityLabel={t("workspace.fileExplorer.folderRecovery.pathPlaceholder")}
        placeholder={t("workspace.fileExplorer.folderRecovery.pathPlaceholder")}
        style={styles.input}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!saving}
        value={path}
        onChangeText={setPath}
      />
      {query === pathValue
        ? suggestions.data
            ?.filter((entry) => entry.path !== pathValue)
            .map((entry) => (
              <Pressable
                accessibilityRole="button"
                key={entry.path}
                onPress={() => setPath(entry.path)}
              >
                <Text style={styles.label}>{entry.path}</Text>
              </Pressable>
            ))
        : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          disabled={saving}
          style={styles.button}
          onPress={() => {
            setOpen(false);
            setError(null);
          }}
        >
          <Text style={styles.label}>{t("common.actions.cancel")}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={saving || !pathValue}
          style={styles.button}
          onPress={() => void save()}
        >
          <Text style={styles.label}>
            {saving
              ? t("workspace.fileExplorer.folderRecovery.saving")
              : t("workspace.fileExplorer.folderRecovery.confirm")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  form: { alignSelf: "stretch", gap: theme.spacing[2] },
  input: {
    borderColor: theme.colors.border,
    borderWidth: theme.borderWidth[1],
    borderRadius: theme.borderRadius.md,
    color: theme.colors.foreground,
    padding: theme.spacing[2],
  },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  button: {
    borderColor: theme.colors.border,
    borderWidth: theme.borderWidth[1],
    borderRadius: theme.borderRadius.full,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
  },
  label: { color: theme.colors.foreground },
  error: { color: theme.colors.destructive },
}));
