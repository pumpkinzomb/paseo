import { useRef, useState } from "react";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useTranslation } from "react-i18next";
import { Trash2 } from "lucide-react-native";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { DensityIcon } from "@/components/ui/density-icon";
import { useRewindAgentMutation } from "@/components/rewind/use-rewind-agent-mutation";
import { confirmDialog } from "@/utils/confirm-dialog";

export function LatestAssistantOmitButton(props: {
  client: DaemonClient | null;
  agentId: string;
  serverId: string;
  messageId: string;
}) {
  const { t } = useTranslation();
  const mutation = useRewindAgentMutation(props);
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
      await mutation.rewindAgent({
        mode: "conversation",
        rewoundText: "",
        omitLatestAssistantResponse: true,
      });
    } catch {
      // The mutation reports the actual error on the tab.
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
