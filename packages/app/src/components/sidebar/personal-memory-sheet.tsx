import { useEffect, useMemo, useState } from "react";
import { Linking, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { OwnerMemoryOperation, OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ProfileSectionIntro } from "@/avatar/profile-section-intro";
import { Button } from "@/components/ui/button";
import { ProfileMarkdownEditor, ProfileMarkdownText } from "./profile-markdown";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { confirmDialog } from "@/utils/confirm-dialog";

type Manage = (operation: OwnerMemoryOperation) => Promise<OwnerMemorySnapshot>;
type Entry = OwnerMemorySnapshot["entries"][number];

export function PersonalMemorySheet({
  name,
  manage,
  onClose,
  fromProfile = false,
}: {
  name: string;
  fromProfile?: boolean;
  manage: Manage;
  onClose(): void;
}) {
  const { t, i18n } = useTranslation();
  const [snapshot, setSnapshot] = useState<OwnerMemorySnapshot>();
  const [failure, setFailure] = useState("");
  const [loading, setLoading] = useState(0);
  const [busy, setBusy] = useState(false);
  const [keyInput, setKey] = useState("");
  const [textInput, setText] = useState("");
  const [reset, setReset] = useState(0);
  const [editor, setEditor] = useState<"add" | "edit" | null>(null);
  const header = useMemo(
    () => ({
      title: t("leadIdentity.memory.title"),
      subtitle: <Text style={styles.detail}>{name}</Text>,
    }),
    [t, name],
  );

  const loadError = t("leadIdentity.failed");
  useEffect(() => {
    let live = true;
    setFailure("");
    void manage({ kind: "read" }).then(
      (data) => {
        if (live) setSnapshot(data);
      },
      (err: unknown) => {
        if (live) setFailure(err instanceof Error ? err.message : loadError);
      },
    );
    return () => {
      live = false;
    };
  }, [manage, loading, loadError]);

  const select = (entry?: Entry) => {
    setEditor(entry ? "edit" : "add");
    setKey(entry?.key ?? "");
    setText(entry?.text ?? "");
    setReset((value) => value + 1);
  };
  const closeEditor = () => {
    setEditor(null);
    setKey("");
    setText("");
  };
  const change = async (operation: OwnerMemoryOperation, closeOnSuccess = false) => {
    if (busy || !snapshot) return;
    setBusy(true);
    setFailure("");
    try {
      setSnapshot(await manage(operation));
      if (closeOnSuccess) closeEditor();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : t("leadIdentity.failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AdaptiveModalSheet visible onClose={onClose} header={header} testID="lead-personal-memory">
      <View style={styles.content}>
        {fromProfile ? (
          <ProfileSectionIntro
            tone="memory"
            title={t("avatar.memoryHint")}
            detail={t("leadIdentity.memory.scope")}
          />
        ) : (
          <Text selectable style={styles.detail}>
            {t("leadIdentity.memory.scope")}
          </Text>
        )}
        {failure ? (
          <View style={styles.notice} accessibilityRole="alert">
            <Text selectable style={styles.text}>
              {failure}
            </Text>
          </View>
        ) : null}
        {!snapshot && !failure ? (
          <Text style={styles.detail}>{t("leadIdentity.loading")}</Text>
        ) : null}
        {failure ? (
          <Button variant="outline" onPress={() => setLoading((value) => value + 1)}>
            {t("leadIdentity.retry")}
          </Button>
        ) : null}
        {snapshot ? (
          <>
            <View style={styles.listHeader}>
              <Text accessibilityRole="header" style={styles.heading}>
                {t("avatar.memoryEntries")}
              </Text>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || editor !== null}
                onPress={() => select()}
                testID="lead-memory-add"
              >
                {t("leadIdentity.memory.new")}
              </Button>
            </View>
            {editor ? (
              <View style={styles.panel} testID="lead-memory-editor">
                <Text accessibilityRole="header" style={styles.heading}>
                  {t(editor === "edit" ? "leadIdentity.memory.edit" : "leadIdentity.memory.new")}
                </Text>
                <Field label={t("leadIdentity.memory.key")}>
                  <FormTextInput
                    initialValue={keyInput}
                    resetKey={reset}
                    onChangeText={setKey}
                    testID="lead-memory-key"
                    editable={editor === "add" && !busy}
                    maxLength={60}
                  />
                </Field>
                <Field label={t("leadIdentity.memory.value")}>
                  <ProfileMarkdownEditor
                    key={reset}
                    compactTools
                    editable={!busy}
                    testID="lead-memory-text"
                    text={textInput}
                    resetKey={reset}
                    onChangeText={setText}
                    multiline
                    maxLength={600}
                  />
                </Field>
                <View style={styles.actions}>
                  <Button
                    disabled={busy || !keyInput.trim() || !textInput.trim()}
                    onPress={() =>
                      void change(
                        {
                          kind: "save",
                          key: keyInput,
                          text: textInput,
                          revision: snapshot.revision,
                        },
                        true,
                      )
                    }
                  >
                    {t("leadIdentity.save")}
                  </Button>
                  <Button variant="outline" disabled={busy} onPress={closeEditor}>
                    {t("leadIdentity.cancel")}
                  </Button>
                </View>
              </View>
            ) : null}
            {!snapshot.entries.length && !editor ? (
              <Text selectable style={styles.detail} testID="lead-memory-empty">
                {t("avatar.memoryEmpty")}
              </Text>
            ) : null}
            {snapshot.entries.map((entry) => (
              <View key={entry.key} style={styles.panel}>
                <Text selectable style={styles.heading}>
                  {entry.key}
                </Text>
                <ProfileMarkdownText text={entry.text} />
                <Text selectable style={styles.detail}>
                  {t(
                    entry.source.kind === "settings"
                      ? "leadIdentity.memory.settingsSource"
                      : "leadIdentity.memory.chatSource",
                  )}
                  {" · "}
                  {new Date(entry.updatedAt).toLocaleString(i18n.language)}
                </Text>
                <View style={styles.actions}>
                  <Button
                    variant="outline"
                    disabled={busy || editor !== null}
                    onPress={() => select(entry)}
                  >
                    {t("leadIdentity.memory.edit")}
                  </Button>
                  <Button
                    variant="outline"
                    disabled={busy || editor !== null}
                    onPress={async () => {
                      if (
                        await confirmDialog({
                          title: t("leadIdentity.memory.delete"),
                          message: entry.key,
                          confirmLabel: t("leadIdentity.memory.delete"),
                          cancelLabel: t("leadIdentity.cancel"),
                        })
                      )
                        await change({
                          kind: "remove",
                          key: entry.key,
                          revision: snapshot.revision,
                        });
                    }}
                  >
                    {t("leadIdentity.memory.delete")}
                  </Button>
                </View>
              </View>
            ))}
            <Button
              variant="outline"
              disabled={busy || editor !== null}
              onPress={() =>
                void change({
                  kind: "toggle",
                  enabled: !snapshot.enabled,
                  revision: snapshot.revision,
                })
              }
            >
              {t(snapshot.enabled ? "leadIdentity.memory.pause" : "leadIdentity.memory.resume")}
            </Button>
            {snapshot.proactive ? (
              <View style={styles.panel} testID="owner-proactive-settings">
                <Text style={styles.heading}>{t("leadIdentity.proactive.title")}</Text>
                <Text selectable style={styles.detail}>
                  {t("leadIdentity.proactive.scope")}
                </Text>
                <Button
                  variant="outline"
                  disabled={busy}
                  onPress={() => {
                    const state = snapshot.proactive!;
                    void change({
                      kind: "proactive-toggle",
                      enabled: !state.enabled,
                      revision: state.revision,
                    });
                  }}
                >
                  {t(
                    snapshot.proactive.enabled
                      ? "leadIdentity.proactive.disable"
                      : "leadIdentity.proactive.enable",
                  )}
                </Button>
                {snapshot.proactive.enabled ? (
                  <>
                    <Text selectable style={styles.detail}>
                      {t("leadIdentity.proactive.publicScope")}
                    </Text>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onPress={() => {
                        const state = snapshot.proactive!;
                        void change({
                          kind: "proactive-public",
                          enabled: !state.publicEnabled,
                          revision: state.revision,
                        });
                      }}
                    >
                      {t(
                        snapshot.proactive.publicEnabled
                          ? "leadIdentity.proactive.disablePublic"
                          : "leadIdentity.proactive.enablePublic",
                      )}
                    </Button>
                  </>
                ) : null}
                {snapshot.proactive.current ? (
                  <View style={styles.suggestion} testID="owner-proactive-current">
                    <Text selectable style={styles.heading}>
                      {snapshot.proactive.current.title}
                    </Text>
                    <Text selectable style={styles.detail}>
                      {snapshot.proactive.current.reason === "deadline"
                        ? t("leadIdentity.proactive.deadline", {
                            date: snapshot.proactive.current.dueDate,
                          })
                        : snapshot.proactive.current.reason === "public-opportunity"
                          ? t("leadIdentity.proactive.publicWhy", {
                              date: snapshot.proactive.current.dueDate,
                            })
                          : t("leadIdentity.proactive.blocked")}
                    </Text>
                    <Text selectable style={styles.detail}>
                      {snapshot.proactive.current.source.kind === "memory"
                        ? t("leadIdentity.proactive.memory", {
                            key: snapshot.proactive.current.source.key,
                          })
                        : t(
                            snapshot.proactive.current.source.kind === "conversation"
                              ? "leadIdentity.proactive.conversation"
                              : snapshot.proactive.current.source.kind === "official-kstartup"
                                ? "leadIdentity.proactive.publicSource"
                                : "leadIdentity.proactive.workspace",
                          )}
                    </Text>
                    {snapshot.proactive.current.source.kind === "official-kstartup" ? (
                      <Button
                        variant="outline"
                        onPress={() => {
                          const source = snapshot.proactive?.current?.source;
                          if (source?.kind === "official-kstartup")
                            void Linking.openURL(source.url).catch(() =>
                              setFailure(t("leadIdentity.failed")),
                            );
                        }}
                      >
                        {t("leadIdentity.proactive.openSource")}
                      </Button>
                    ) : null}
                    <Button
                      variant="outline"
                      disabled={busy}
                      onPress={() => {
                        const state = snapshot.proactive!;
                        if (state.current)
                          void change({
                            kind: "proactive-dismiss",
                            id: state.current.id,
                            revision: state.revision,
                          });
                      }}
                    >
                      {t("leadIdentity.proactive.dismiss")}
                    </Button>
                  </View>
                ) : null}
              </View>
            ) : null}
          </>
        ) : null}
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: { padding: theme.spacing[4], gap: theme.spacing[3] },
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  heading: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  detail: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  panel: {
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
    borderWidth: theme.borderWidth[1],
    borderRadius: theme.borderRadius.lg,
  },
  suggestion: {
    gap: theme.spacing[2],
    marginTop: theme.spacing[1],
    padding: theme.spacing[3],
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.md,
  },
  notice: {
    padding: theme.spacing[3],
    backgroundColor: theme.colors.surface1,
    borderLeftWidth: theme.borderWidth[1],
    borderLeftColor: theme.colors.destructive,
    borderRadius: theme.borderRadius.md,
  },
  listHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
}));
