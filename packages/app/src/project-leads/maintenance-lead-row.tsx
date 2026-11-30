import { useCallback, useState } from "react";
import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { ComposerTrackRow } from "@/composer/tracks";
import { useToast } from "@/contexts/toast-context";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";

export function MaintenanceLeadRow({
  serverId,
  agentId,
  workspaceId,
}: {
  serverId: string;
  agentId: string;
  workspaceId: string;
}) {
  const feature = useHostFeature(serverId, "maintenanceLeadRoute");
  const client = useHostRuntimeClient(serverId);
  const permissions = client?.getLastServerInfoMessage()?.permissions;
  const canManage =
    feature &&
    ["daemon.manage", "workspace.manage", "access.manage"].every((permission) =>
      permissions?.some((granted) => granted === permission),
    );
  const { config, patchConfig } = useDaemonConfig(canManage ? serverId : null);
  const { t } = useTranslation();
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const current = config?.maintenanceLeadRoute;
  const isSelected = current?.agentId === agentId && current.workspaceId === workspaceId;
  const title = t(isSelected ? "projectLeads.clearMaintenance" : "projectLeads.setMaintenance");
  const update = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    try {
      if (
        !isSelected &&
        !(await confirmDialog({
          title,
          message: t("projectLeads.maintenanceConfirmation"),
          confirmLabel: title,
          cancelLabel: t("common.cancel"),
        }))
      )
        return;
      const saved = await patchConfig({
        maintenanceLeadRoute: isSelected ? null : { agentId, workspaceId },
      });
      if (!saved) throw Error(t("projectLeads.disconnected"));
    } catch (error) {
      toast.error(toErrorMessage(error));
    } finally {
      setSaving(false);
    }
  }, [agentId, isSelected, patchConfig, saving, t, title, toast, workspaceId]);
  if (!canManage || !config) return null;
  return (
    <ComposerTrackRow onPress={update} closeOnSelect={false} disabled={saving}>
      <Text style={styles.label}>{title}</Text>
    </ComposerTrackRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  label: { color: theme.colors.foreground, fontSize: 13 },
}));
