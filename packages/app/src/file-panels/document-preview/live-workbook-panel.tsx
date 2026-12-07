import type { BuiltinFilePanelProps } from "../panels";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import type { PluginFilePanelProps, PluginFile } from "@getpaseo/plugin/client";
import { LIVE_WORKBOOK_MAX_BYTES, liveWorkbookPreviewRpc } from "@getpaseo/plugin";
import { callPluginRpc } from "@getpaseo/plugin/client/host";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppActivelyVisible } from "@/hooks/use-app-visible";
import { useSessionStore } from "@/stores/session-store";
import { FilePanelLoading } from "../loading";
import { DocumentPreviewView } from "./panel";
import { StyleSheet } from "react-native-unistyles";

type Workbook = Awaited<ReturnType<typeof liveWorkbookPreviewRpc.output.parseAsync>>;
type WorkbookState = {
  file: PluginFile;
  rendering?: { result: Workbook; capturedAt: string };
  busy?: boolean;
  error?: "workbookTooLarge" | "workbookFailed";
};

export function LiveWorkbookFilePanel({ file, host }: BuiltinFilePanelProps) {
  const { t } = useTranslation();
  const client = useSessionStore((state) => state.sessions[host.id]?.client ?? null);
  const active = useRetainedPanelActive();
  const visible = useAppActivelyVisible();
  const [state, setState] = useState<WorkbookState>(() => ({ file }));
  const serial = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    if (!active || !visible || !client) return;
    let generation = 0;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (immediate = false) => {
      const current = ++generation;
      clearTimeout(timer);
      const owns = () => !closed && current === generation;
      const show = (next: Omit<WorkbookState, "file">) => {
        if (owns()) setState({ file, ...next });
      };
      const render = async () => {
        if (!owns()) return;
        if (file.size > LIVE_WORKBOOK_MAX_BYTES) return show({ error: "workbookTooLarge" });
        setState((previous) => ({
          file,
          rendering: previous.file === file ? previous.rendering : undefined,
          busy: true,
        }));
        try {
          const bytes = await file.readBytes();
          if (!owns()) return;
          if (bytes.byteLength > LIVE_WORKBOOK_MAX_BYTES)
            return show({ error: "workbookTooLarge" });
          const result = await callPluginRpc(
            liveWorkbookPreviewRpc,
            (method, input) => client.invokePluginRpc("document-preview", method, input),
            bytes,
          );
          show({ rendering: { result, capturedAt: new Date().toISOString() } });
        } catch {
          show({ error: "workbookFailed" });
        }
      };
      timer = setTimeout(
        () => {
          serial.current = serial.current.then(render, render);
        },
        immediate ? 0 : 350,
      );
    };
    const unwatch = file.watch((event) => {
      if (event.type === "changed") schedule();
      else {
        generation++;
        clearTimeout(timer);
        setState({ file, error: "workbookFailed" });
      }
    });
    schedule(true);
    return () => {
      closed = true;
      clearTimeout(timer);
      unwatch();
    };
  }, [active, client, file, visible]);

  const snapshot = state.file === file ? state : undefined;
  const rendering = snapshot?.rendering;
  if (!client || snapshot?.error) {
    return (
      <View style={styles.error}>
        <Text accessibilityRole="alert" style={styles.caption}>
          {t(
            snapshot?.error === "workbookTooLarge"
              ? "documentPreview.workbookTooLarge"
              : "documentPreview.workbookFailed",
          )}
        </Text>
      </View>
    );
  }
  if (!rendering) return <FilePanelLoading />;
  return (
    <DocumentPreviewView
      live
      updating={snapshot.busy}
      artifact={{
        title: file.name,
        content: rendering.result.content,
        capturedAt: rendering.capturedAt,
        warnings: rendering.result.missingResources
          ? ["native-renderer", "missing-resources"]
          : ["native-renderer"],
        sourceUrl: null,
      }}
      pdf={null}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  error: { flex: 1, alignItems: "center", justifyContent: "center", padding: theme.spacing[4] },
  caption: { color: theme.colors.foregroundMuted, textAlign: "center" },
}));
