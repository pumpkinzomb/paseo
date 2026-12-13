import { memo, useCallback } from "react";
import { useTranslation } from "react-i18next";
import Summary from "lucide-react-native/icons/summary";
import { useDisclosureHold } from "@/agent-stream/disclosure";
import { ExpandableBadge } from "@/components/message";
import { useOverviewSummaryLabel } from "@/tool-calls/detail-level/overview/label";
import type { TurnSummaryItem } from "@/types/stream";

/**
 * The badge for a completed turn's tool activity, styled like a tool-call group.
 * Pressing it reveals the actions in timeline order without moving the conversation.
 */
export const TurnSummaryLine = memo(function TurnSummaryLine({
  item,
  onExpandedChange,
}: {
  item: TurnSummaryItem;
  onExpandedChange: (hostId: string, expanded: boolean) => void;
}) {
  const { t } = useTranslation();
  const label =
    useOverviewSummaryLabel(item.tools) ||
    t(item.isLive ? "turnSummary.working" : "turnSummary.details");
  const hold = useDisclosureHold();
  const toggle = useCallback(
    () => hold(() => onExpandedChange(item.hostId, !item.expanded)),
    [hold, onExpandedChange, item.expanded, item.hostId],
  );

  return (
    <ExpandableBadge
      testID="turn-summary"
      label={label}
      icon={Summary}
      isExpanded={item.expanded}
      isLoading={Boolean(item.isLive && !item.expanded)}
      onToggle={toggle}
      borderlessWhenExpanded
    />
  );
});
