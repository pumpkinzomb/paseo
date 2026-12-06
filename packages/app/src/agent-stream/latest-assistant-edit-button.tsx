import { confirmDialog } from "@/utils/confirm-dialog";
import { useEffect, useRef, useState } from "react";
import { Modal, Text, View } from "react-native";
import { Pencil } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { Button } from "@/components/ui/button";
import { DensityIcon } from "@/components/ui/density-icon";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import { toErrorMessage } from "@/utils/error-messages";

interface AssistantEditProps {
  client: DaemonClient;
  serverId: string;
  agentId: string;
  messageId: string;
  boundary: { epoch: string; seq: number };
  text: string;
  allowPostTool?: true;
}

const MAX_EDIT_LENGTH = 32_000;

export function LatestAssistantEditButton(props: AssistantEditProps) {
  const { t } = useTranslation();
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [canSave, setCanSave] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<EditingTextInputHandle>(null);
  const busy = useRef(false);
  const show = useStableEvent(() => {
    setCanSave(false);
    setError(null);
    setOpen(true);
  });
  const cancel = useStableEvent(() => {
    if (!busy.current) setOpen(false);
  });
  const change = useStableEvent((text: string) => {
    const length = text.trim().length;
    setCanSave(length > 0 && length <= MAX_EDIT_LENGTH && text !== props.text);
    setError(length > MAX_EDIT_LENGTH ? t("rewind.answerActions.tooLong") : null);
  });
  const submitChange = useStableEvent(async (replacement: string | undefined) => {
    if (!active.current || busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      await props.client.editLatestAssistantAnswer({
        agentId: props.agentId,
        messageId: props.messageId,
        boundary: props.boundary,
        ...(replacement !== undefined ? { replacement } : {}),
        ...(props.allowPostTool ? { allowPostTool: true } : {}),
      });
      if (active.current) setOpen(false);
      await getHostRuntimeStore().fetchAgentTimeline(
        props.serverId,
        props.agentId,
        planTimelineTailFetch(),
      );
    } catch (problem) {
      if (active.current) setError(toErrorMessage(problem));
    } finally {
      busy.current = false;
      if (active.current) setPending(false);
    }
  });

  const save = useStableEvent(async () => {
    const replacement = input.current?.getText();
    const length = replacement?.trim().length ?? 0;
    if (!replacement || !length || length > MAX_EDIT_LENGTH || replacement === props.text) return;
    await submitChange(replacement);
  });
  const remove = useStableEvent(async () => {
    if (!props.allowPostTool || !active.current || busy.current) return;
    const approved = await confirmDialog({
      title: t("rewind.actions.omitAssistant"),
      message: t("rewind.answerActions.removeTextOnly"),
      cancelLabel: t("common.actions.cancel"),
      confirmLabel: t("common.actions.delete"),
      destructive: true,
    });
    if (approved) await submitChange(undefined);
  });

  return (
    <>
      <ToolbarButton
        tooltipSide="top"
        label={t("rewind.actions.editAnswer")}
        testID="edit-latest-assistant-answer"
        onPress={show}
      >
        <DensityIcon icon={Pencil} size="sm" color="foregroundMuted" />
      </ToolbarButton>
      {open ? (
        <Modal transparent animationType="fade" visible onRequestClose={cancel}>
          <View style={styles.overlay}>
            <View style={styles.panel}>
              <Text accessibilityRole="header" style={styles.heading}>
                {t("rewind.actions.editAnswer")}
              </Text>
              <Text style={styles.text}>
                {t(props.allowPostTool ? "rewind.answerActions.preserveActions" : "rewind.editAnswerBody")}
              </Text>
              <EditingTextInput
                ref={input}
                accessibilityLabel={t("rewind.actions.editAnswer")}
                initialValue={props.text}
                multiline
                style={styles.input}
                editable={!pending}
                onChangeText={change}
              />
              {error ? (
                <Text accessibilityRole="alert" style={styles.text}>
                  {error}
                </Text>
              ) : null}
              <View style={styles.actions}>
                {props.allowPostTool ? (
                  <Button variant="outline" onPress={remove} disabled={pending}>
                    {t("rewind.actions.omitAssistant")}
                  </Button>
                ) : null}
                <Button variant="outline" onPress={cancel} disabled={pending}>
                  {t("common.actions.cancel")}
                </Button>
                <Button variant="default" onPress={save} disabled={pending || !canSave}>
                  {t("rewind.saveAnswer")}
                </Button>
              </View>
            </View>
          </View>
        </Modal>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  overlay: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: "#0006",
    padding: 20,
  },
  panel: {
    width: "100%",
    maxWidth: 720,
    maxHeight: "85%",
    backgroundColor: theme.colors.surface1,
    borderRadius: 12,
    padding: 18,
    gap: 10,
  },
  heading: { fontSize: 17, fontWeight: "600", color: theme.colors.foreground },
  text: { color: theme.colors.foreground },
  input: {
    minHeight: 160,
    maxHeight: 420,
    padding: 10,
    borderRadius: 8,
    textAlignVertical: "top",
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface0,
  },
  actions: { flexDirection: "row", justifyContent: "flex-end", gap: 10 },
}));
