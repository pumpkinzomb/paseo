import { useRef, useState } from "react";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useTranslation } from "react-i18next";
import { Trash2 } from "lucide-react-native";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { DensityIcon } from "@/components/ui/density-icon";
import { useToast } from "@/contexts/toast-context";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import { toErrorMessage } from "@/utils/error-messages";
import { confirmDialog } from "@/utils/confirm-dialog";

export function LatestAssistantOmitButton(props: {
  client: DaemonClient | null;
  agentId: string;
  serverId: string;
  messageId: string;
  boundary: { epoch: string; seq: number };
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const remove = useStableEvent(async () => {
    if (!props.client || busy.current) return;
    busy.current = true;
    setPending(true);
    try {
      const confirmed = await confirmDialog({
        title: t("rewind.actions.omitAssistant"),
        message: t("rewind.omitAssistantBody"),
        confirmLabel: t("common.actions.delete"),
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      });
      if (!confirmed) return;
      await props.client.omitLatestAssistantAnswer({
        agentId: props.agentId,
        messageId: props.messageId,
        boundary: props.boundary,
      });
      await getHostRuntimeStore().fetchAgentTimeline(
        props.serverId, props.agentId, planTimelineTailFetch(),
      );
    } catch (error) {
      toast.error(toErrorMessage(error));
    } finally {
      busy.current = false;
      setPending(false);
    }
  });
  return (
    <ToolbarButton
      tooltipSide="top"
      label={t("rewind.actions.omitAssistant")}
      testID="omit-latest-assistant-response"
      disabled={pending || !props.client}
      onPress={remove}
    >
      <DensityIcon icon={Trash2} size="sm" color="foregroundMuted" />
    </ToolbarButton>
  );
}
