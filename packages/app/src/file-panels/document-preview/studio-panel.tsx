import type { BuiltinFilePanelProps } from "../panels";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { useFileText } from "@getpaseo/plugin/client";
import { callPluginRpc } from "@getpaseo/plugin/client/host";
import {
  createStudioFormulaEvaluator,
  studioCellFromInput,
  studioCellInput,
  StudioDocumentSchema,
  StudioEditSchema,
  STUDIO_FILE_MAX_BYTES,
  STUDIO_MAX_ROWS,
  STUDIO_MAX_COLUMNS,
  STUDIO_MAX_ITEMS,
  STUDIO_MAX_SHEETS,
  studioApplyRpc,
  studioExportRpc,
  type StudioDocument,
  type StudioEdit,
} from "@getpaseo/plugin";
import { usePaneContext } from "@/panels/pane-context";
import { useFileDownload } from "@/hooks/use-file-download";
import { useWorkspaceDirectory } from "@/stores/session-store-hooks";
import { resolveWorkspaceFilePaths } from "@/workspace/file-open";
import { useSessionStore } from "@/stores/session-store";
import { FilePanelLoading } from "../loading";

const columnName = (index: number): string => {
  let result = "";
  for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) {
    result = String.fromCharCode(65 + ((n - 1) % 26)) + result;
  }
  return result;
};

function readStudio(text: string): StudioDocument | null {
  if (
    text.length > STUDIO_FILE_MAX_BYTES ||
    new TextEncoder().encode(text).length > STUDIO_FILE_MAX_BYTES
  )
    return null;
  try {
    return StudioDocumentSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

export function StudioFilePanel(props: BuiltinFilePanelProps) {
  return (
    <ReadStudioPanel
      key={JSON.stringify([props.host.id, props.workspaceId, props.file.path])}
      {...props}
    />
  );
}

function ReadStudioPanel({ file, host, workspaceId, tab }: BuiltinFilePanelProps) {
  const { i18n } = useTranslation();
  const { openTab } = usePaneContext();
  const workspaceRoot = useWorkspaceDirectory(host.id, workspaceId) ?? "";
  const requestDownload = useFileDownload({
    serverId: host.id,
    workspaceId,
    workspaceRoot,
  });
  const copy = labels(i18n.resolvedLanguage?.startsWith("ko") ?? false);
  const client = useSessionStore((state) => state.sessions[host.id]?.client ?? null);
  const state = useFileText(file);
  const text = state.status === "ready" ? state.text : null;
  const parsed = useMemo(() => (text === null ? null : readStudio(text)), [text]);
  const [applied, setApplied] = useState<StudioDocument | null>(null);
  // A watch read started before the RPC commit must never overwrite its result.
  const current = parsed && applied && applied.revision > parsed.revision ? applied : parsed;
  if (!current) {
    if (state.status === "loading") return <FilePanelLoading />;
    return (
      <Text accessibilityRole="alert" style={styles.error}>
        {copy.readError}
      </Text>
    );
  }
  const invoke = (method: string, input: unknown) => {
    if (!client) throw new Error(copy.disconnected);
    return client.invokePluginRpc("document-preview", method, input);
  };
  return (
    <StudioEditor
      document={current}
      openFile={(path) => openTab({ kind: "file", path })}
      tab={tab}
      downloadFile={
        workspaceRoot
          ? (path) => {
              const relative = resolveWorkspaceFilePaths({
                path,
                workspaceRoot,
              })?.relativePath;
              const fileName = relative?.split("/").at(-1);
              if (relative && fileName) requestDownload({ path: relative, fileName });
            }
          : undefined
      }
      apply={async (revision, edit) => {
        try {
          const updated = await callPluginRpc(studioApplyRpc, invoke, {
            workspaceId,
            path: file.path,
            revision,
            edit,
          });
          setApplied(updated);
        } catch (error) {
          // Also reload on conflict in case the file watcher has not delivered the write yet.
          const updated = await file.readText().then(readStudio, () => null);
          if (updated && updated.revision > revision) setApplied(updated);
          throw error;
        }
      }}
      exportFile={async (revision) => {
        const result = await callPluginRpc(studioExportRpc, invoke, {
          workspaceId,
          path: file.path,
          revision,
        });
        return result.path;
      }}
    />
  );
}

function labels(ko: boolean) {
  return ko
    ? {
        readError: "작업 문서를 읽을 수 없습니다.",
        disconnected: "호스트가 연결되지 않았습니다.",
        agent: "에이전트가 업데이트함",
        user: "사용자가 저장함",
        revision: "버전",
        exportLabel: "내보내기",
        exported: "내보낸 파일",
        save: "저장",
        replace: "내 편집으로 덮어쓰기",
        conflict: "이 항목이 편집 중에 바뀌었습니다. 입력은 보존되었습니다.",
        failed: "저장에 실패했습니다. 입력은 보존되었습니다.",
        exportFailed: "내보내기에 실패했습니다.",
        discard: "편집 취소",
        empty: "아직 항목이 없습니다.",
        addSheet: "시트 추가",
        sheetName: "새 시트 이름",
        addParagraph: "문단 추가",
        paragraph: "문단",
        addSlide: "슬라이드 추가",
        slide: "슬라이드",
        title: "제목",
        body: "본문",
        prev: "이전 행",
        next: "다음 행",
        prevColumns: "이전 열",
        nextColumns: "다음 열",
        cell: "셀",
        invalidCell:
          "셀 참조, SUM 또는 AVERAGE를 사용해 주세요. 수식을 텍스트로 저장하려면 앞에 작은따옴표를 붙이세요.",
        unsaved: "저장하지 않은 편집이 있습니다.",
        showChange: "에이전트 변경 보기",
        original: "참조 원본 열기",
        openExport: "내보낸 파일 열기",
        downloadExport: "내보낸 파일 다운로드",
        downloadOriginal: "참조 원본 다운로드",
      }
    : {
        readError: "Could not read this studio file.",
        disconnected: "Host is disconnected.",
        agent: "Updated by agent",
        user: "Saved by you",
        revision: "Revision",
        exportLabel: "Export",
        exported: "Exported file",
        save: "Save",
        replace: "Replace with my edit",
        conflict: "This item changed while you were editing. Your draft was kept.",
        failed: "Save failed. Your draft was kept.",
        exportFailed: "Export failed.",
        discard: "Discard draft",
        empty: "No items yet.",
        addSheet: "Add sheet",
        sheetName: "New sheet name",
        addParagraph: "Add paragraph",
        paragraph: "Paragraph",
        addSlide: "Add slide",
        slide: "Slide",
        title: "Title",
        body: "Body",
        prev: "Previous rows",
        next: "Next rows",
        prevColumns: "Previous columns",
        nextColumns: "Next columns",
        cell: "Cell",
        invalidCell:
          "Use a cell reference, SUM, or AVERAGE. Start with an apostrophe to save formula text.",
        unsaved: "You have unsaved edits.",
        showChange: "Show agent change",
        original: "Open reference original",
        openExport: "Open exported file",
        downloadExport: "Download exported file",
        downloadOriginal: "Download reference original",
      };
}

type Values = readonly string[];
type Draft = { base: Values; values: Values };
const equal = (a: Values, b: Values) =>
  a.length === b.length && a.every((value, i) => value === b[i]);
const initialGrid = { cell: "A1", row: 0, column: 0 };
const rowCount = 10;
const columnCount = 6;
const maxRows = STUDIO_MAX_ROWS;
const maxColumns = STUDIO_MAX_COLUMNS;

export function StudioEditor({
  document,
  apply,
  exportFile,
  openFile,
  downloadFile,
  tab,
}: {
  document: StudioDocument;
  apply: (revision: number, edit: StudioEdit) => Promise<void>;
  exportFile: (revision: number) => Promise<string>;
  openFile?: (path: string) => void;
  downloadFile?: (path: string) => void;
  tab?: BuiltinFilePanelProps["tab"];
}) {
  const { i18n } = useTranslation();
  const copy = labels(i18n.resolvedLanguage?.startsWith("ko") ?? false);
  const { content, lastEdit } = document;
  const calculate = useMemo(
    () => (content.kind === "workbook" ? createStudioFormulaEvaluator(content.sheets) : null),
    [content],
  );
  const [selected, select] = useState(0);
  const [grids, setGrids] = useState<Partial<Record<number, typeof initialGrid>>>({});
  const { cell, row, column } = grids[selected] ?? initialGrid;
  const setGrid = (patch: Partial<typeof initialGrid>, index = selected) =>
    setGrids((previous) => ({
      ...previous,
      [index]: { ...(previous[index] ?? initialGrid), ...patch },
    }));
  const setCell = (next: string) => setGrid({ cell: next });
  const setRow = (next: number) => setGrid({ row: next });
  const setColumn = (next: number) => setGrid({ column: next });
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<"save" | "export" | null>(null);
  const [exported, setExported] = useState<string | null>(null);
  const locked = useRef(false);

  const run = async (type: "save" | "export", action: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setFailure(null);
    try {
      await action();
    } catch {
      setFailure(type);
    } finally {
      setBusy(false);
      locked.current = false;
    }
  };
  const discard = (key: string) => {
    setDrafts((previous) => {
      const { [key]: dropped, ...remaining } = previous;
      void dropped;
      return remaining;
    });
  };
  const save = (key: string, edit: StudioEdit) => {
    void run("save", async () => {
      await apply(document.revision, edit);
      discard(key);
    });
  };
  const field = (
    key: string,
    base: Values,
    fields: readonly { label: string; multiline?: boolean }[],
    makeEdit: (values: Values) => StudioEdit,
    saveLabel = copy.save,
    valid: (values: Values) => boolean = () => true,
    invalidMessage?: string,
  ) => {
    const draft = drafts[key];
    const values = draft?.values ?? base;
    const dirty = !!draft && !equal(draft.base, values);
    const conflicted = dirty && !equal(base, draft.base) && !equal(base, values);
    const edit = makeEdit(values);
    const invalid = !valid(values) || !StudioEditSchema.safeParse(edit).success;
    const highlighted =
      lastEdit?.actor === "agent" &&
      ((lastEdit.edit.type === "paragraph" && key === "paragraph:" + lastEdit.edit.index) ||
        (lastEdit.edit.type === "slide" && key === "slide:" + lastEdit.edit.index));
    return (
      <View style={[styles.editor, highlighted && styles.changed]} key={key}>
        {fields.map(({ label, multiline }, index) => (
          <View key={label} style={styles.field}>
            <Text style={styles.meta}>{label}</Text>
            <TextInput
              accessibilityLabel={label}
              editable={!busy}
              multiline={multiline}
              style={[styles.input, multiline && styles.multiline]}
              value={values[index] ?? ""}
              onChangeText={(value) => {
                const next = [...values];
                next[index] = value;
                setDrafts((previous) => ({
                  ...previous,
                  [key]: { base: draft?.base ?? base, values: next },
                }));
              }}
            />
          </View>
        ))}
        {conflicted && (
          <Text accessibilityRole="alert" style={styles.error}>
            {copy.conflict}
          </Text>
        )}
        {dirty && invalid && invalidMessage && (
          <Text accessibilityRole="alert" style={styles.error}>
            {invalidMessage}
          </Text>
        )}
        <View style={styles.actions}>
          <Action
            label={conflicted ? copy.replace : saveLabel}
            disabled={busy || !dirty || invalid}
            onPress={() => save(key, edit)}
          />
          {dirty && <Action label={copy.discard} disabled={busy} onPress={() => discard(key)} />}
        </View>
      </View>
    );
  };

  let surface: ReactNode;
  if (content.kind === "workbook") {
    const sheet = content.sheets[selected];
    const agentDelta =
      lastEdit?.actor === "agent" &&
      lastEdit.edit.type === "cells" &&
      lastEdit.edit.sheet === selected
        ? lastEdit.edit.cells
        : {};
    const columns = Array.from({ length: Math.min(columnCount, maxColumns - column) }, (_, i) =>
      columnName(column + i),
    );
    surface = (
      <>
        <View style={styles.actions}>
          {content.sheets.map(({ name }, i) => (
            <Action key={i} label={name} selected={selected === i} onPress={() => select(i)} />
          ))}
        </View>
        {sheet && (
          <>
            <View style={styles.actions}>
              <Action
                label={copy.prev}
                disabled={!row}
                onPress={() => setRow(Math.max(0, row - rowCount))}
              />
              <Action
                label={copy.next}
                disabled={row + rowCount >= maxRows}
                onPress={() => setRow(row + rowCount)}
              />
              <Action
                label={copy.prevColumns}
                disabled={!column}
                onPress={() => setColumn(Math.max(0, column - columnCount))}
              />
              <Action
                label={copy.nextColumns}
                disabled={column + columnCount >= maxColumns}
                onPress={() => setColumn(column + columnCount)}
              />
            </View>
            <ScrollView horizontal>
              <View>
                <View style={styles.gridRow}>
                  <Text style={styles.rowLabel}>#</Text>
                  {columns.map((col) => (
                    <Text key={col} style={styles.columnLabel}>
                      {col}
                    </Text>
                  ))}
                </View>
                {Array.from({ length: Math.min(rowCount, maxRows - row) }, (_, i) => (
                  <View key={i} style={styles.gridRow}>
                    <Text style={styles.rowLabel}>{row + i + 1}</Text>
                    {columns.map((col) => {
                      const address = col + (row + i + 1);
                      const result = calculate?.(selected, address);
                      return (
                        <Pressable
                          key={address}
                          accessibilityRole="button"
                          accessibilityLabel={copy.cell + " " + address}
                          accessibilityState={{ selected: address === cell }}
                          onPress={() => setCell(address)}
                          style={[
                            styles.cell,
                            Object.hasOwn(agentDelta, address) && styles.changed,
                            address === cell && styles.selected,
                          ]}
                        >
                          <Text style={styles.caption} numberOfLines={1}>
                            {typeof result === "object" ? result.error : (result ?? "")}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ))}
              </View>
            </ScrollView>
            {field(
              "cell:" + selected + ":" + cell,
              [studioCellInput(sheet.cells[cell])],
              [{ label: cell }],
              ([value]) => ({
                type: "cells",
                sheet: selected,
                cells: { [cell]: studioCellFromInput(value!) },
              }),
              copy.save,
              undefined,
              copy.invalidCell,
            )}
          </>
        )}
        {content.sheets.length < STUDIO_MAX_SHEETS &&
          field(
            "new-sheet",
            [""],
            [{ label: copy.sheetName }],
            ([name]) => ({ type: "addSheet", name: name!.trim() }),
            copy.addSheet,
            ([name]) =>
              !!name?.trim() &&
              !content.sheets.some(
                (item) => item.name.toLowerCase() === name!.trim().toLowerCase(),
              ),
          )}
      </>
    );
  } else if (content.kind === "document") {
    surface = (
      <>
        {!content.paragraphs.length && <Text style={styles.meta}>{copy.empty}</Text>}
        {content.paragraphs.map((text, index) =>
          field(
            "paragraph:" + index,
            [text],
            [{ label: copy.paragraph + " " + (index + 1), multiline: true }],
            ([newText]) => ({ type: "paragraph", index, text: newText! }),
          ),
        )}
        {content.paragraphs.length < STUDIO_MAX_ITEMS &&
          field(
            "new-paragraph",
            [""],
            [{ label: copy.addParagraph, multiline: true }],
            ([text]) => ({ type: "addParagraph", text: text! }),
            copy.addParagraph,
            ([text]) => !!text?.trim(),
          )}
      </>
    );
  } else {
    const slide = content.slides[selected];
    surface = (
      <>
        <View style={styles.actions}>
          {content.slides.map((item, index) => (
            <Action
              key={index}
              label={item.title || copy.slide + " " + (index + 1)}
              selected={selected === index}
              onPress={() => select(index)}
            />
          ))}
        </View>
        {slide &&
          field(
            "slide:" + selected,
            [slide.title, slide.body],
            [{ label: copy.title }, { label: copy.body, multiline: true }],
            ([title, body]) => ({
              type: "slide",
              index: selected,
              title: title!,
              body: body!,
            }),
          )}
        {content.slides.length < STUDIO_MAX_ITEMS &&
          field(
            "new-slide",
            ["", ""],
            [
              { label: copy.addSlide + " · " + copy.title },
              { label: copy.addSlide + " · " + copy.body, multiline: true },
            ],
            ([title, body]) => ({
              type: "addSlide",
              title: title!,
              body: body!,
            }),
            copy.addSlide,
            ([title, body]) => !!(title?.trim() || body?.trim()),
          )}
      </>
    );
  }
  const hasDrafts = Object.values(drafts).some(({ base, values }) => !equal(base, values));
  useEffect(() => {
    tab?.setModified(hasDrafts);
  }, [tab, hasDrafts]);
  useEffect(() => () => tab?.setModified(false), [tab]);
  const format = { workbook: "XLSX", document: "DOCX", presentation: "PPTX" }[content.kind];
  const locateAgentEdit =
    lastEdit?.actor === "agent" &&
    (lastEdit.edit.type === "cells" ||
      lastEdit.edit.type === "addSheet" ||
      lastEdit.edit.type === "slide" ||
      lastEdit.edit.type === "addSlide")
      ? () => {
          const edit = lastEdit.edit;
          if (content.kind === "workbook") {
            if (edit.type === "addSheet") select(content.sheets.length - 1);
            if (edit.type === "cells") {
              const address = Object.keys(edit.cells)[0];
              if (!address) return;
              const split = address.search(/[0-9]/);
              const col =
                Array.from(address.slice(0, split)).reduce(
                  (n, c) => n * 26 + c.charCodeAt(0) - 64,
                  0,
                ) - 1;
              const r = Number(address.slice(split)) - 1;
              select(edit.sheet);
              setGrid(
                {
                  cell: address,
                  row: Math.floor(r / rowCount) * rowCount,
                  column: Math.floor(col / columnCount) * columnCount,
                },
                edit.sheet,
              );
            }
          }
          if (content.kind === "presentation") {
            if (edit.type === "slide") select(edit.index);
            if (edit.type === "addSlide") select(content.slides.length - 1);
          }
        }
      : null;
  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <View style={styles.header}>
        <Text accessibilityRole="header" style={styles.title}>
          {document.title}
        </Text>
        <Text accessibilityLiveRegion="polite" style={styles.meta}>
          {[
            lastEdit?.actor === "agent"
              ? copy.agent
              : lastEdit?.actor === "user"
                ? copy.user
                : null,
            copy.revision + " " + document.revision,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
        <View style={styles.actions}>
          <Action
            label={copy.exportLabel + " " + format}
            disabled={busy || hasDrafts}
            onPress={() => {
              void run("export", async () => {
                setExported(await exportFile(document.revision));
              });
            }}
          />
          {document.originalPath && openFile && (
            <Action label={copy.original} onPress={() => openFile(document.originalPath!)} />
          )}
          {document.originalPath && downloadFile && (
            <Action
              label={copy.downloadOriginal}
              onPress={() => downloadFile(document.originalPath!)}
            />
          )}
          {locateAgentEdit && <Action label={copy.showChange} onPress={locateAgentEdit} />}
          {hasDrafts && <Text style={styles.meta}>{copy.unsaved}</Text>}
        </View>
        {exported && openFile && (
          <Action label={copy.openExport} onPress={() => openFile(exported)} />
        )}
        {exported && downloadFile && (
          <Action label={copy.downloadExport} onPress={() => downloadFile(exported)} />
        )}
        {exported && (
          <Text selectable style={styles.meta}>
            {copy.exported}: {exported}
          </Text>
        )}
        {failure && (
          <Text accessibilityRole="alert" style={styles.error}>
            {failure === "save" ? copy.failed : copy.exportFailed}
          </Text>
        )}
      </View>
      {surface}
    </ScrollView>
  );
}

function Action({
  label,
  disabled,
  selected,
  onPress,
}: {
  label: string;
  disabled?: boolean;
  selected?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.action, selected && styles.selected, disabled && styles.disabled]}
    >
      <Text style={styles.caption} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { flex: 1, backgroundColor: theme.colors.surface0 },
  content: { gap: 12, padding: 12 },
  header: {
    gap: 8,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
  },
  title: { color: theme.colors.foreground, fontSize: 17, fontWeight: "600" },
  caption: { color: theme.colors.foreground, fontSize: 13 },
  meta: { color: theme.colors.foregroundMuted, fontSize: 12 },
  error: { color: theme.colors.foreground, fontSize: 13, paddingVertical: 6 },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  action: {
    maxWidth: "100%",
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 5,
    paddingVertical: 5,
    paddingHorizontal: 8,
  },
  disabled: { opacity: 0.5 },
  selected: { backgroundColor: theme.colors.surface2 },
  changed: { borderColor: theme.colors.foregroundMuted, borderWidth: 1 },
  gridRow: { flexDirection: "row" },
  cell: {
    width: 98,
    height: 28,
    paddingHorizontal: 5,
    justifyContent: "center",
    borderWidth: 0.5,
    borderColor: theme.colors.border,
  },
  columnLabel: {
    width: 98,
    textAlign: "center",
    color: theme.colors.foregroundMuted,
    paddingVertical: 5,
  },
  rowLabel: {
    width: 56,
    textAlign: "center",
    color: theme.colors.foregroundMuted,
    paddingVertical: 5,
  },
  editor: {
    gap: 6,
    padding: 8,
    borderWidth: 1,
    borderRadius: 5,
    borderColor: theme.colors.border,
  },
  field: { gap: 4 },
  input: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 5,
    padding: 6,
    color: theme.colors.foreground,
  },
  multiline: { minHeight: 80, textAlignVertical: "top" },
}));
