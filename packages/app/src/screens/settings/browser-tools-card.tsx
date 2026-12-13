import React, { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Switch } from "@/components/ui/switch";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { useSettingsRowLayout } from "@/components/settings/row-density";
import {
  createBrowserToolsPatch,
  getBrowserToolsCardState,
  getBrowserToolsMutationViewState,
} from "./browser-tools-config";

export function BrowserToolsOptInCard({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const layout = useSettingsRowLayout();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { config, patchConfig } = useDaemonConfig(serverId);
  const state = getBrowserToolsCardState({ isConnected, config });
  const mutation = useMutation({
    mutationFn: async (next: boolean) => {
      const result = await patchConfig(createBrowserToolsPatch(next));
      if (!result) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      return result;
    },
  });
  const mutationView = getBrowserToolsMutationViewState({
    isPending: mutation.isPending,
    error: mutation.error,
  });

  const handleValueChange = useCallback(
    (next: boolean) => {
      mutation.mutate(next);
    },
    [mutation],
  );

  const hint = useMemo(
    () => (
      <View>
        <Text style={layout.hint}>{state.warning}</Text>
        {mutationView.loadingText ? (
          <Text style={layout.hint} testID="host-page-browser-tools-loading">
            {mutationView.loadingText}
          </Text>
        ) : null}
      </View>
    ),
    [layout.hint, mutationView.loadingText, state.warning],
  );

  if (!state.isVisible) return null;

  return (
    <SettingsCard testID="host-page-browser-tools-card">
      <SettingsRow
        label={state.title}
        hint={hint}
        error={mutationView.errorText ?? undefined}
        errorTestID="host-page-browser-tools-error"
      >
        <Switch
          value={state.isEnabled}
          onValueChange={handleValueChange}
          disabled={mutationView.isSwitchDisabled}
          accessibilityLabel="Enable browser tools"
          testID="host-page-browser-tools-switch"
        />
      </SettingsRow>
    </SettingsCard>
  );
}
