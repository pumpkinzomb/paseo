import { useCallback, useEffect, useMemo, useState } from "react";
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
  showProactive = false,
  fromProfile = false,
}: {
  name: string;
  showProactive?: boolean;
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
  const local = snapshot?.context?.scope === "conversation";
  const header = useMemo(
    () => ({
      title: t(local ? "leadIdentity.history.title" : "leadIdentity.memory.title"),
      subtitle: <Text style={styles.detail}>{name}</Text>,
    }),
    [t, name, local],
  );

  const loadError = t("leadIdentity.failed");
  useEffect(() => {
    let live = true;
    setFailure("");
    void manage({ kind: "read" }).then(
      (data) => {
        if (live) setSnapshot(data);
        return data;
      },
      (err: unknown) => {
        if (live) setFailure(err instanceof Error ? err.message : loadError);
      },
    );
    return () => {
      live = false;
    };
  }, [manage, loading, loadError]);

  const select = useCallback((entry?: Entry) => {
    setEditor(entry ? "edit" : "add");
    setKey(entry?.key ?? "");
    setText(entry?.text ?? "");
    setReset((value) => value + 1);
  }, []);
  const closeEditor = useCallback(() => {
    setEditor(null);
    setKey("");
    setText("");
  }, []);
  const change = useCallback(
    async (operation: OwnerMemoryOperation, closeOnSuccess = false) => {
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
    },
    [snapshot, busy, manage, t, closeEditor],
  );

  const reload = useCallback(() => setLoading((value) => value + 1), []);
  const proactiveActions = useMemo(() => {
    const state = snapshot?.proactive;
    if (!state) return;
    const toggle = () => {
      void change({
        kind: "proactive-toggle",
        enabled: !state.enabled,
        revision: state.revision,
      });
    };
    const togglePublic = () => {
      void change({
        kind: "proactive-public",
        enabled: !state.publicEnabled,
        revision: state.revision,
      });
    };
    const openLink = () => {
      const source = state?.current?.source;
      if (source?.kind === "official-kstartup")
        void Linking.openURL(source.url).catch(() => setFailure(t("leadIdentity.failed")));
    };
    const dismiss = () => {
      if (state.current)
        void change({
          kind: "proactive-dismiss",
          id: state.current.id,
          revision: state.revision,
        });
    };
    return { toggle, togglePublic, openLink, dismiss, state };
  }, [snapshot, change, t]);
  function renderProactive({
    toggle,
    togglePublic,
    openLink,
    dismiss,
    state,
  }: NonNullable<typeof proactiveActions>) {
    function explain() {
      const current = state.current;
      if (!current) return null;
      if (current.reason === "deadline")
        return t("leadIdentity.proactive.deadline", { date: current.dueDate });
      if (current.reason === "public-opportunity")
        return t("leadIdentity.proactive.publicWhy", { date: current.dueDate });
      return t("leadIdentity.proactive.blocked");
    }
    function sourceText() {
      const source = state.current?.source;
      if (source?.kind === "memory") return t("leadIdentity.proactive.memory", { key: source.key });
      if (source?.kind === "conversation") return t("leadIdentity.proactive.conversation");
      return t(
        source?.kind === "official-kstartup"
          ? "leadIdentity.proactive.publicSource"
          : "leadIdentity.proactive.workspace",
      );
    }
    return (
      <View style={styles.panel} testID="owner-proactive-settings">
        <Text style={styles.heading}>{t("leadIdentity.proactive.title")}</Text>
        <Text selectable style={styles.detail}>
          {t("leadIdentity.proactive.scope")}
        </Text>
        <Button variant="outline" disabled={busy} onPress={toggle}>
          {t(state.enabled ? "leadIdentity.proactive.disable" : "leadIdentity.proactive.enable")}
        </Button>
        {state.enabled ? (
          <>
            <Text selectable style={styles.detail}>
              {t("leadIdentity.proactive.publicScope")}
            </Text>
            <Button variant="outline" disabled={busy} onPress={togglePublic}>
              {t(
                state.publicEnabled
                  ? "leadIdentity.proactive.disablePublic"
                  : "leadIdentity.proactive.enablePublic",
              )}
            </Button>
          </>
        ) : null}
        {state.current ? (
          <View style={styles.suggestion} testID="owner-proactive-current">
            <Text selectable style={styles.heading}>
              {state.current.title}
            </Text>
            <Text selectable style={styles.detail}>
              {explain()}
            </Text>
            <Text selectable style={styles.detail}>
              {sourceText()}
            </Text>
            {state.current.source.kind === "official-kstartup" ? (
              <Button variant="outline" onPress={openLink}>
                {t("leadIdentity.proactive.openSource")}
              </Button>
            ) : null}
            <Button variant="outline" disabled={busy} onPress={dismiss}>
              {t("leadIdentity.proactive.dismiss")}
            </Button>
          </View>
        ) : null}
      </View>
    );
  }
  const actions = useMemo(() => {
    if (!snapshot) return;
    const saveNote = () =>
      void change(
        {
          kind: "save",
          key: keyInput,
          text: textInput,
          revision: snapshot.revision,
        },
        true,
      );
    const removeNote = (entry: Entry) => async () => {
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
    };
    const toggleMemory = () =>
      void change({
        kind: "toggle",
        enabled: !snapshot.enabled,
        revision: snapshot.revision,
      });
    const review = () => void change({ kind: "read", reviewHistory: true });
    const recover = (key: string, text: string) => {
      select();
      setKey(key);
      setText(text);
    };
    const addNote = () => select();
    const editNote = (entry: Entry) => () => select(entry);
    return { saveNote, removeNote, toggleMemory, addNote, editNote, review, recover };
  }, [snapshot, change, keyInput, textInput, select, t]);
  const linkedVisible = snapshot ? showLinked(snapshot, editor) : false;
  const linkedPanel = linkedVisible ? <LinkedMemorySearch manage={manage} /> : null;
  function renderNotebook() {
    if (!actions || !snapshot) return null;
    const newKey = keyInput.normalize("NFKC").trim().toLowerCase();
    const duplicate =
      editor === "add" &&
      snapshot.entries.some((entry) => entry.key.normalize("NFKC").trim().toLowerCase() === newKey);
    const { saveNote, removeNote, toggleMemory, addNote, editNote } = actions;
    return (
      <>
        {linkedPanel}
        <View style={styles.listHeader}>
          <Text accessibilityRole="header" style={styles.heading}>
            {t("avatar.memoryEntries")}
          </Text>
          <Button
            size="sm"
            variant="outline"
            disabled={busy || editor !== null}
            onPress={addNote}
            testID="lead-memory-add"
          >
            {t("leadIdentity.memory.new")}
          </Button>
        </View>
        <HistoryReview
          snapshot={snapshot}
          editing={editor !== null}
          busy={busy}
          review={actions.review}
          recover={actions.recover}
        />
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
              {duplicate ? (
                <Text style={styles.detail}>{t("leadIdentity.history.duplicate")}</Text>
              ) : null}
              <Button
                disabled={busy || duplicate || !keyInput.trim() || !textInput.trim()}
                onPress={saveNote}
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
            <Insight snapshot={snapshot} name={entry.key} />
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
                onPress={editNote(entry)}
              >
                {t("leadIdentity.memory.edit")}
              </Button>
              <Button
                variant="outline"
                disabled={busy || editor !== null}
                onPress={removeNote(entry)}
              >
                {t("leadIdentity.memory.delete")}
              </Button>
            </View>
          </View>
        ))}
        <Button variant="outline" disabled={busy || editor !== null} onPress={toggleMemory}>
          {t(snapshot.enabled ? "leadIdentity.memory.pause" : "leadIdentity.memory.resume")}
        </Button>
        {snapshot.enabled && snapshot.context && <ConversationHistory context={snapshot.context} />}
        {showProactive && proactiveActions && renderProactive(proactiveActions)}
      </>
    );
  }
  return (
    <AdaptiveModalSheet visible onClose={onClose} header={header} testID="lead-personal-memory">
      <View style={styles.content}>
        {fromProfile ? (
          <ProfileSectionIntro
            tone="memory"
            title={t("avatar.memoryHint")}
            detail={t(local ? "leadIdentity.history.scope" : "leadIdentity.memory.scope")}
          />
        ) : (
          <Text selectable style={styles.detail}>
            {t(local ? "leadIdentity.history.scope" : "leadIdentity.memory.scope")}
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
          <Button variant="outline" onPress={reload}>
            {t("leadIdentity.retry")}
          </Button>
        ) : null}
        {renderNotebook()}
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

function ConversationHistory({
  context,
}: {
  context: NonNullable<OwnerMemorySnapshot["context"]>;
}) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const { checkpoint, compactions, episodes } = context;
  const [past, setPast] = useState(false);
  const togglePast = useCallback(() => setPast((v) => !v), []);
  const toggleExpanded = useCallback(() => setExpanded((v) => !v), []);
  const date = (at: string) => new Date(at).toLocaleString(i18n.language);
  return (
    <>
      <View style={styles.panel}>
        <Text style={styles.heading}>{t("leadIdentity.history.recent")}</Text>
        <Text style={styles.detail}>
          {t("leadIdentity.history.pending", { total: context.pending })}
        </Text>
        {context.recovery && (
          <Text selectable style={styles.detail}>
            {t("leadIdentity.history.recovery", { experiences: 0, ...context.recovery })}
          </Text>
        )}
        {episodes.slice(0, past ? 6 : 1).map((episode) => (
          <View key={episode.at}>
            <Text style={styles.heading}>{date(episode.at)}</Text>
            {episode.requests.map((request) => (
              <Text selectable key={request} style={styles.detail}>
                • {request}
              </Text>
            ))}
          </View>
        ))}
        {episodes.length > 1 && (
          <Button variant="outline" onPress={togglePast}>
            {t(past ? "leadIdentity.history.less" : "leadIdentity.history.earlier")}
          </Button>
        )}
      </View>
      {checkpoint && (
        <View style={styles.panel}>
          <Text style={styles.heading}>
            {t("leadIdentity.history.checkpoint")} · {date(checkpoint.savedAt)}
          </Text>
          <Text selectable style={styles.detail}>
            {checkpoint.progress}
          </Text>
          <Text selectable style={styles.detail}>
            {checkpoint.nextStep}
          </Text>
        </View>
      )}
      <View style={styles.panel}>
        <Text style={styles.heading}>{t("leadIdentity.history.compactions")}</Text>
        {!compactions.length && (
          <Text style={styles.detail}>{t("leadIdentity.history.empty")}</Text>
        )}
        {compactions.slice(0, expanded ? 5 : 1).map((event) => (
          <View key={event.at} style={styles.panel}>
            <Text style={styles.heading}>
              {date(event.at)}
              {event.preTokens != null
                ? " · " +
                  t("leadIdentity.history.before", { total: event.preTokens.toLocaleString() })
                : ""}
            </Text>
            <Text style={styles.detail}>
              {t(
                event.summary
                  ? "leadIdentity.history.provider"
                  : fallbackLabel(event.requests.length),
              )}
            </Text>
            {event.summary ? (
              <Text selectable style={styles.detail}>
                {event.summary}
              </Text>
            ) : (
              Array.from(new Set(event.requests)).map((request) => (
                <Text selectable key={request} style={styles.detail}>
                  • {request}
                </Text>
              ))
            )}
          </View>
        ))}
        {compactions.length > 1 && (
          <Button variant="outline" onPress={toggleExpanded}>
            {t(expanded ? "leadIdentity.history.less" : "leadIdentity.history.more")}
          </Button>
        )}
      </View>
    </>
  );
}
function fallbackLabel(count: number) {
  return count ? "leadIdentity.history.restored" : "leadIdentity.history.unavailable";
}

function Insight({ snapshot, name }: { snapshot: OwnerMemorySnapshot; name: string }) {
  const { t, i18n } = useTranslation();
  const data = snapshot.context?.insights?.find((item) => item.key === name);
  if (!data) return null;
  const labels = {
    direct: t("leadIdentity.history.direct"),
    strong: t("leadIdentity.history.strong"),
    supported: t("leadIdentity.history.supported"),
    aging: t("leadIdentity.history.aging"),
  };
  return (
    <>
      {data.evidence > 0 && (
        <Text selectable style={styles.detail}>
          {labels[data.strength]} ·{" "}
          {t("leadIdentity.history.support", {
            total: data.evidence,
            date: new Date(data.lastConfirmed).toLocaleDateString(i18n.language),
          })}
        </Text>
      )}
      {data.previous && (
        <Text selectable style={styles.detail}>
          {t("leadIdentity.history.previous")} · {data.previous}
        </Text>
      )}
      {data.related.length > 0 && (
        <Text selectable style={styles.detail}>
          {t("leadIdentity.history.related")} · {data.related.join(" · ")}
        </Text>
      )}
    </>
  );
}
function HistoryReview({
  snapshot,
  editing,
  busy,
  review,
  recover,
}: {
  snapshot: OwnerMemorySnapshot;
  editing: boolean;
  busy: boolean;
  review: () => void;
  recover: (key: string, text: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(true);
  const toggle = useCallback(() => setExpanded((prev) => !prev), []);
  const choose = (key: string, text: string) => () => recover(key, text);
  const context = snapshot.context;
  if (!snapshot.enabled || !context?.insights || editing) return null;
  const result = context.review;
  if (!result)
    return (
      <Button size="sm" variant="outline" disabled={busy} onPress={review}>
        {t("leadIdentity.history.review")}
      </Button>
    );
  const q = result.quality;
  return (
    <View style={styles.panel} testID="memory-review">
      <View style={styles.listHeader}>
        <Text style={styles.heading}>
          {t("leadIdentity.history.found", { total: result.candidates.length })}
        </Text>
        <Button variant="outline" size="sm" onPress={toggle}>
          {t(expanded ? "leadIdentity.history.less" : "leadIdentity.history.expand")}
        </Button>
      </View>
      {expanded && (
        <>
          <Text style={styles.detail}>
            {t("leadIdentity.history.examined", { total: result.examined })}
          </Text>
          {result.after > 0 && (
            <Text style={styles.detail}>
              {t("leadIdentity.history.since", {
                date: new Date(result.after).toLocaleString(i18n.language),
              })}
            </Text>
          )}
          <Text style={styles.detail}>
            {t("leadIdentity.history.check", {
              matched: q.matched,
              unclear: q.unclear,
              conflict: q.conflict,
            })}
          </Text>
          {result.candidates.map((item) => (
            <View key={item.key} style={styles.suggestion}>
              <Text selectable style={styles.heading}>
                {item.text}
              </Text>
              <Text style={styles.detail}>
                {t("leadIdentity.history.repeated", { total: item.count })}
              </Text>
              <Text style={styles.detail} selectable>
                {item.examples.join("\n")}
              </Text>
              <Button
                disabled={busy}
                size="sm"
                variant="outline"
                onPress={choose(item.key, item.text)}
              >
                {t("leadIdentity.history.draft")}
              </Button>
            </View>
          ))}
        </>
      )}
    </View>
  );
}
function showLinked(snapshot: OwnerMemorySnapshot, editor: string | null) {
  return snapshot.enabled && snapshot.context?.canSearchLeads && !editor;
}
function LinkedMemorySearch({ manage }: { manage: Manage }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<OwnerMemorySnapshot["linked"]>();
  const clear = useCallback((text: string) => {
    setQuery(text);
    setResult(undefined);
    setPage(0);
    setError(false);
  }, []);
  const run = useCallback(
    async (index: number) => {
      if (pending) return;
      setPending(true);
      setError(false);
      setResult(undefined);
      try {
        const data = await manage({
          kind: "read",
          search: { query: query.trim(), page: index, automatic: false },
        });
        if (!data.enabled || !data.context?.canSearchLeads || !data.linked)
          throw Error("Unavailable");
        setPage(index);
        setResult(data.linked);
      } catch {
        setError(true);
      } finally {
        setPending(false);
      }
    },
    [manage, pending, query],
  );
  const search = useCallback(() => void run(0), [run]);
  let actionLabel = query.trim() ? "leadIdentity.history.search" : "leadIdentity.history.browse";
  if (pending) actionLabel = "leadIdentity.history.searching";
  const previous = useCallback(() => void run(page - 1), [page, run]);
  const next = useCallback(() => void run(page + 1), [page, run]);
  return (
    <View style={styles.panel} testID="linked-lead-memory">
      <Text style={styles.heading}>{t("leadIdentity.history.network")}</Text>
      <Text style={styles.detail}>{t("leadIdentity.history.networkHint")}</Text>
      <Field label={t("leadIdentity.history.networkQuery")}>
        <FormTextInput
          initialValue={query}
          editable={!pending}
          maxLength={200}
          onChangeText={clear}
        />
      </Field>
      <Button variant="outline" disabled={pending} onPress={search}>
        {t(actionLabel)}
      </Button>
      {error && <Text style={styles.detail}>{t("leadIdentity.failed")}</Text>}
      {result && (
        <>
          {result.unavailable.length > 0 && (
            <Text selectable style={styles.detail}>
              {t("leadIdentity.history.unavailableHosts")} · {result.unavailable.join(", ")}
            </Text>
          )}
          {!result.hits.length && (
            <Text style={styles.detail}>{t("leadIdentity.history.noHits")}</Text>
          )}
          {result.hits.map((hit) => (
            <View
              style={styles.panel}
              key={JSON.stringify([hit.host, hit.lead, hit.key, hit.updatedAt])}
            >
              <Text selectable style={styles.detail}>
                {hit.host} · {hit.lead}
              </Text>
              <Text selectable style={styles.heading}>
                {hit.key}
              </Text>
              <Text selectable style={styles.text}>
                {hit.text}
              </Text>
              <Text style={styles.detail}>
                {new Date(hit.updatedAt).toLocaleDateString()}
                {hit.aging ? " · " + t("leadIdentity.history.confirmAgain") : ""}
              </Text>
            </View>
          ))}
          {page > 0 && (
            <Button size="sm" variant="outline" onPress={previous}>
              {t("leadIdentity.history.previousPage")}
            </Button>
          )}
          {result.more && (
            <Button size="sm" variant="outline" onPress={next}>
              {t("leadIdentity.history.nextPage")}
            </Button>
          )}
        </>
      )}
    </View>
  );
}
