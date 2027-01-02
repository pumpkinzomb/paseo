import { isLegacyMemoryTopic } from "@getpaseo/protocol/memory-quality";
import { MemoryMap } from "./memory-map-view";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Linking, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import type { OwnerMemoryOperation, OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ProfileSectionIntro } from "@/avatar/profile-section-intro";
import { Button } from "@/components/ui/button";
import { ProfileMarkdownEditor, ProfileMarkdownText } from "./profile-markdown";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { confirmDialog } from "@/utils/confirm-dialog";

type Manage = (operation: OwnerMemoryOperation) => Promise<OwnerMemorySnapshot>;
type Entry = OwnerMemorySnapshot["entries"][number];

function savedEntries(snapshot: OwnerMemorySnapshot) {
  return snapshot.entries
    .filter((entry) => !isLegacyMemoryTopic(entry))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

const pageSize = 3;
function useNotebookPage(snapshot?: OwnerMemorySnapshot) {
  const { t } = useTranslation();
  const [limit, setLimit] = useState(pageSize);
  const entries = snapshot?.entries ?? [];
  const more = useCallback(() => setLimit((n) => n + pageSize), []);
  const reveal = useCallback((data: OwnerMemorySnapshot, key: string) => {
    const index = savedEntries(data).findIndex(
      (item) => item.key.toLowerCase() === key.normalize("NFKC").trim().toLowerCase(),
    );
    if (index >= 0) setLimit((n) => Math.max(n, Math.ceil((index + 1) / pageSize) * pageSize));
  }, []);
  const pager =
    entries.length > limit ? (
      <Button testID="more-memories" size="sm" variant="outline" onPress={more}>
        {t("leadIdentity.history.more")} · {limit} / {entries.length}
      </Button>
    ) : null;
  return { visibleEntries: entries.slice(0, limit), pager, reveal };
}
export function PersonalMemorySheet({
  name,
  subscribeToFinish,
  manage,
  onClose,
  showProactive = false,
  fromProfile = false,
}: {
  name: string;
  subscribeToFinish?: (refresh: () => void) => (() => void) | undefined;
  showProactive?: boolean;
  fromProfile?: boolean;
  manage: Manage;
  onClose(): void;
}) {
  const { t, i18n } = useTranslation();
  const [snapshot, setSnapshot] = useState<OwnerMemorySnapshot>();
  const notebook = useMemo(
    () => snapshot && { ...snapshot, entries: savedEntries(snapshot) },
    [snapshot],
  );
  const { visibleEntries, pager, reveal } = useNotebookPage(notebook);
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

  const deferred = useRef(false);
  const editing = !!editor || busy;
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
        const next = await manage(operation);
        setSnapshot(next);
        if (operation.kind === "save") reveal(next, operation.key);
        if (closeOnSuccess) closeEditor();
      } catch (error) {
        setFailure(error instanceof Error ? error.message : t("leadIdentity.failed"));
      } finally {
        setBusy(false);
      }
    },
    [snapshot, busy, manage, t, closeEditor, reveal],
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
    return { toggle, openLink, dismiss, state };
  }, [snapshot, change, t]);
  function renderProactive({
    toggle,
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
    const addNote = () => select();
    const editNote = (entry: Entry) => () => select(entry);
    return { saveNote, removeNote, toggleMemory, addNote, editNote };
  }, [snapshot, change, keyInput, textInput, select, t]);
  useEffect(() => {
    if (!editing && deferred.current) {
      deferred.current = false;
      reload();
    }
    return subscribeToFinish?.(() => {
      if (editing) deferred.current = true;
      else reload();
    });
  }, [subscribeToFinish, reload, editing]);
  function renderExtras() {
    if (!snapshot) return null;
    return (
      <>
        {snapshot.enabled && snapshot.context && (
          <MemoryGaps snapshot={snapshot} manage={manage} reload={reload} editing={editing} />
        )}
        {showProactive && proactiveActions && renderProactive(proactiveActions)}
      </>
    );
  }
  function renderNotebook() {
    if (!actions || !snapshot || !notebook) return null;
    const newKey = keyInput.normalize("NFKC").trim().toLowerCase();
    const duplicate =
      editor === "add" &&
      snapshot.entries.some((entry) => entry.key.normalize("NFKC").trim().toLowerCase() === newKey);
    const { saveNote, removeNote, toggleMemory, addNote, editNote } = actions;
    return (
      <>
        <View style={styles.listHeader}>
          <Text accessibilityRole="header" style={styles.heading}>
            {t("avatar.memoryEntries")} · {notebook.entries.length}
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
        <MemoryMap snapshot={notebook} edit={select} busy={busy} editing={!!editor} />
        {showLinked(snapshot, editor) && (
          <LinkedNotebooks manage={manage} hasNotes={!!notebook.entries.length} />
        )}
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
        {!notebook.entries.length && !editor ? (
          <Text selectable style={styles.detail} testID="lead-memory-empty">
            {t("avatar.memoryEmpty")}
          </Text>
        ) : null}
        {visibleEntries.map((entry) => (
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
        {pager}
        <Button variant="outline" disabled={busy || editor !== null} onPress={toggleMemory}>
          {t(snapshot.enabled ? "leadIdentity.memory.pause" : "leadIdentity.memory.resume")}
        </Button>
        {renderExtras()}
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
  repairHeading: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 1,
  },
  listHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  track: { height: 4, borderRadius: 2, backgroundColor: theme.colors.surface2, overflow: "hidden" },
  fill: { height: 4, borderRadius: 2, backgroundColor: theme.colors.accent },
  rowBody: { flex: 1, minWidth: 120, gap: theme.spacing[1] },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
}));

type RetryTarget = Extract<OwnerMemoryOperation, { kind: "retry-memory" }>["target"];
function useRepair({
  snapshot,
  manage,
  reload,
  editing,
}: {
  snapshot: OwnerMemorySnapshot;
  manage: Manage;
  reload: () => void;
  editing: boolean;
}) {
  const [live, setLive] = useState<OwnerMemorySnapshot>();
  const [limit, setLimit] = useState(pageSize);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(false);
  const lock = useRef(false);
  const latest = live && live.revision >= snapshot.revision ? live.context : snapshot.context;
  const progress = latest?.repair;
  const gaps = latest?.gaps ?? [];
  const delay = progress?.running ? 2500 : 12000;
  const supports = !!snapshot.context?.repair;
  useEffect(() => {
    setLive(undefined);
  }, [snapshot]);
  useEffect(() => {
    if (!supports || sending || editing) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await manage({ kind: "read", progressOnly: true });
        if (!active || lock.current) return;
        if (
          !next.enabled ||
          (next.revision !== snapshot.revision && !next.context?.repair?.running)
        ) {
          reload();
          return;
        }
        setLive(next);
        setError(false);
      } catch {
        if (active) setError(true);
      } finally {
        if (active) timer = setTimeout(poll, delay);
      }
    };
    timer = setTimeout(poll, delay);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [manage, supports, delay, editing, sending, reload, snapshot.revision]);
  const retry = useCallback(
    async (target: RetryTarget) => {
      if (lock.current || editing || !supports) return;
      lock.current = true;
      setSending(true);
      setError(false);
      try {
        const result = await manage({ kind: "retry-memory", revision: snapshot.revision, target });
        setLive(result);
        if (!result.context?.repair?.running) reload();
      } catch {
        setError(true);
      } finally {
        lock.current = false;
        setSending(false);
      }
    },
    [editing, supports, manage, snapshot.revision, reload],
  );
  const expand = useCallback(() => setLimit((n) => n + pageSize), []);
  const disabled = !!(editing || sending || progress?.running);
  return { progress, gaps, latest, error, disabled, retry, expand, supports, limit, sending };
}
function repairVisibility(progress: Progress | undefined, error: boolean, count: number) {
  const showProgress = !!progress && (progress.total > 0 || (progress.running && !progress.batch));
  const showError = error || progress?.error;
  return {
    showProgress,
    showError,
    visible: !!(count || showProgress || showError || progress?.batch),
  };
}
function MemoryGaps({
  snapshot,
  manage,
  reload,
  editing,
}: {
  snapshot: OwnerMemorySnapshot;
  manage: Manage;
  reload: () => void;
  editing: boolean;
}) {
  const { t } = useTranslation();
  const { progress, gaps, latest, error, disabled, retry, expand, supports, limit, sending } =
    useRepair({
      snapshot,
      manage,
      reload,
      editing,
    });
  const retryAll = useCallback(() => retry({ kind: "failed-gaps" }), [retry]);
  const { showProgress, showError, visible } = repairVisibility(progress, error, gaps.length);
  if (!visible) return null;
  return (
    <View style={styles.panel}>
      {showProgress && progress && (
        <RepairMeter sending={sending} progress={progress} retry={retry} disabled={disabled} />
      )}
      {gaps.length > 0 && (
        <View style={styles.listHeader}>
          <Text style={styles.heading}>
            {t("leadIdentity.history.gaps", { total: latest?.gapCount ?? gaps.length })}
          </Text>
          {!!progress?.failedGaps && (
            <Button size="sm" variant="outline" disabled={disabled} onPress={retryAll}>
              {t("leadIdentity.history.retryAll", { total: progress.failedGaps })}
            </Button>
          )}
        </View>
      )}
      {progress?.batch && (
        <Text style={styles.detail}>{t("leadIdentity.history.batchProgress", progress.batch)}</Text>
      )}
      {gaps.slice(0, limit).map((gap) => (
        <GapRow key={gap.id} gap={gap} supports={supports} disabled={disabled} retry={retry} />
      ))}
      {gaps.length > limit && (
        <Button size="sm" variant="outline" onPress={expand}>
          {t("leadIdentity.history.more")}
        </Button>
      )}
      {!supports && <Text style={styles.detail}>{t("leadIdentity.history.retryHint")}</Text>}
      {showError && <Text style={styles.detail}>{t("leadIdentity.history.retryError")}</Text>}
    </View>
  );
}
function GapRow({
  gap,
  supports,
  disabled,
  retry,
}: {
  gap: NonNullable<NonNullable<OwnerMemorySnapshot["context"]>["gaps"]>[number];
  supports: boolean;
  disabled: boolean;
  retry: (target: RetryTarget) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const start = useCallback(() => retry({ kind: "gap", id: gap.id }), [retry, gap.id]);
  const from = new Date(gap.from);
  const to = new Date(gap.to);
  const date = (at: Date, withDate = true) =>
    new Intl.DateTimeFormat(i18n.language, {
      ...(withDate ? { month: "short" as const, day: "numeric" as const } : {}),
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    }).format(at);
  return (
    <View style={styles.listHeader}>
      <View style={styles.rowBody}>
        <Text style={styles.text}>
          {gap.provider} · {t(`leadIdentity.history.gap_${gap.reason}` as const)}
        </Text>
        <Text selectable style={styles.detail}>
          {date(from)} – {date(to, from.toDateString() !== to.toDateString())}
        </Text>
      </View>
      {supports && (
        <Button size="sm" variant="outline" disabled={disabled} onPress={start}>
          {t("leadIdentity.history.retryGap")}
        </Button>
      )}
    </View>
  );
}
type Progress = NonNullable<NonNullable<OwnerMemorySnapshot["context"]>["repair"]>;
const ThemedSpinner = withUnistyles(LoadingSpinner);
const spinnerColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
function RepairMeter({
  sending,
  progress: p,
  retry,
  disabled,
}: {
  sending: boolean;
  progress: Progress;
  retry: (target: RetryTarget) => Promise<void>;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const start = useCallback(() => retry({ kind: "history" }), [retry]);
  const idlePhase = p.phase === "pending" ? "waiting" : p.phase;
  const busy = sending || (p.running && !p.batch);
  const phase = busy ? "pending" : idlePhase;
  const label = t(`leadIdentity.history.phase_${phase}` as const);
  const scanned = p.scanned ?? p.processed;
  const outstanding = scanned - p.processed;
  const ratio = p.total ? Math.min(100, Math.floor((100 * scanned) / p.total)) : 0;
  const value = useMemo(() => ({ min: 0, max: p.total, now: scanned }), [p.total, scanned]);
  const fill = useMemo(() => [styles.fill, { width: `${ratio}%` as const }], [ratio]);
  return (
    <>
      <View style={styles.listHeader}>
        <View style={styles.repairHeading}>
          <Text style={styles.heading}>{label}</Text>
          {busy && <ThemedSpinner size={14} uniProps={spinnerColor} accessibilityLabel={label} />}
        </View>
        {p.total > 0 && (
          <Text style={styles.detail}>
            {scanned} / {p.total} · {ratio}%
          </Text>
        )}
      </View>
      {p.total > 0 && (
        <>
          <View
            style={styles.track}
            accessibilityRole="progressbar"
            accessibilityLabel={t("leadIdentity.history.title")}
            accessibilityValue={value}
          >
            <View style={fill} />
          </View>
          <Text style={styles.detail}>
            {t("leadIdentity.history.totals", { ...p, remaining: p.total - scanned })}
          </Text>
          {outstanding > 0 && (
            <Text style={styles.detail}>
              {t("leadIdentity.history.recheckCount", { total: outstanding })}
            </Text>
          )}
        </>
      )}
      {p.remaining > 0 && !p.running && !sending && (
        <Button size="sm" variant="outline" disabled={disabled} onPress={start}>
          {t(p.failed ? "leadIdentity.history.retryFailed" : "leadIdentity.history.resumeRepair", {
            failed: p.failed,
          })}
        </Button>
      )}
    </>
  );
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
function showLinked(snapshot: OwnerMemorySnapshot, editor: string | null) {
  return snapshot.enabled && snapshot.context?.canSearchLeads && !editor;
}
function LinkedNotebooks({ manage, hasNotes }: { manage: Manage; hasNotes: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((value) => !value), []);
  return (
    <>
      {hasNotes && (
        <Button variant="outline" onPress={toggle} testID="linked-memory-toggle">
          {t(open ? "leadIdentity.history.less" : "leadIdentity.history.network")}
        </Button>
      )}
      {(open || !hasNotes) && <LinkedMemorySearch manage={manage} />}
    </>
  );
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
