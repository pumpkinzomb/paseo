import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Modal, ScrollView, Text, View } from "react-native";
import { RotateCw } from "lucide-react-native";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { DensityIcon } from "@/components/ui/density-icon";
import { useStableEvent } from "@/hooks/use-stable-event";
import { confirmDialog } from "@/utils/confirm-dialog";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import { useToast } from "@/contexts/toast-context";
import { toErrorMessage } from "@/utils/error-messages";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";

interface RerollButtonProps {
  client: DaemonClient | null;
  serverId: string;
  agentId: string;
  provider: string;
  model: string;
  preservesToolActions?: boolean;
  messageId: string;
  boundary: { epoch: string; seq: number };
}

export function LatestAssistantRerollButton(props: RerollButtonProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const busy = useRef(false);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const [pending, setPending] = useState(false);
  const [draft, setDraft] = useState<{ token: string; model: string; text: string } | null>(null);
  const targetLabel = `${props.provider} · ${props.model}`;
  const request = () => ({
    agentId: props.agentId,
    messageId: props.messageId,
    boundary: props.boundary,
  });
  const generate = useStableEvent(async () => {
    if (!props.client || busy.current) return;
    const client = props.client;
    const input = request();
    busy.current = true;
    setPending(true);
    try {
      const consent = await confirmDialog({
        title: t("rewind.actions.reroll"),
        message: [
          targetLabel,
          t("rewind.rerollConsent"),
          ...(props.preservesToolActions ? [t("rewind.answerActions.preserveActions")] : []),
        ].join("\n\n"),
        confirmLabel: t("rewind.actions.reroll"),
        cancelLabel: t("common.actions.cancel"),
      });
      if (!consent || !active.current) return;
      const alternative = await client.regenerateAnswer({
        ...input,
        expectedProvider: props.provider,
        expectedModel: props.model,
      });
      if (active.current) setDraft(alternative);
    } catch (error) {
      if (active.current) toast.error(`${targetLabel}: ${toErrorMessage(error)}`);
    } finally {
      busy.current = false;
      if (active.current) setPending(false);
    }
  });
  const select = useStableEvent(async () => {
    if (!props.client || busy.current || !draft) return;
    busy.current = true;
    setPending(true);
    try {
      await props.client.selectRegeneratedAnswer({ ...request(), token: draft.token });
      if (active.current) setDraft(null);
      await getHostRuntimeStore().fetchAgentTimeline(
        props.serverId,
        props.agentId,
        planTimelineTailFetch(),
      );
    } catch (error) {
      if (active.current) toast.error(`${targetLabel}: ${toErrorMessage(error)}`);
    } finally {
      busy.current = false;
      if (active.current) setPending(false);
    }
  });
  const cancel = useStableEvent(() => {
    if (!busy.current) setDraft(null);
  });
  return (
    <>
      <ToolbarButton
        tooltipSide="top"
        label={t("rewind.actions.reroll")}
        testID="reroll-latest-assistant-response"
        disabled={pending || !props.client}
        onPress={generate}
      >
        <DensityIcon icon={RotateCw} size="sm" color="foregroundMuted" />
      </ToolbarButton>
      {draft ? (
        <Modal transparent animationType="fade" visible onRequestClose={cancel}>
          <View style={styles.overlay}>
            <View style={styles.panel}>
              <Text accessibilityRole="header" style={styles.heading}>
                {t("rewind.actions.reroll")}
              </Text>
              <Text style={styles.text}>
                {props.provider} · {draft.model}
              </Text>
              <ScrollView style={styles.body}>
                <Text selectable style={styles.text}>
                  {draft.text}
                </Text>
              </ScrollView>
              <View style={styles.actions}>
                <Button variant="outline" disabled={pending} onPress={cancel}>
                  {t("rewind.keepOriginal")}
                </Button>
                <Button variant="default" disabled={pending} onPress={select}>
                  {t("rewind.useAnswer")}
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
  panel: { width: "100%", maxWidth: 720, maxHeight: "85%", borderRadius: 12, padding: 18, gap: 10 },
  heading: { fontSize: 17, fontWeight: "600", color: theme.colors.foreground },
  text: { color: theme.colors.foreground },
  body: { minHeight: 80, maxHeight: 420 },
  actions: { flexDirection: "row", justifyContent: "flex-end", gap: 10 },
}));
