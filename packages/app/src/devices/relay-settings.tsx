import { useFetchQuery } from "@/data/query";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation } from "@tanstack/react-query";
import type { SetRelayConfigInput } from "@getpaseo/client";
import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import {
  SettingsSwitch,
  SettingsDetailRow,
  SettingsInput,
  SettingsAction,
  SettingsRow,
} from "@/components/settings";
import { useRelayHost } from "./use-relay-host";
import { describeRelay, describeRelayLock, relayConfirmation } from "./relay-hint";
import {
  describeRelayServerForm,
  savedRelayServerDraft,
  type RelayServerImpact,
} from "./relay-server-form";

interface Change {
  input: SetRelayConfigInput;
  impact: RelayServerImpact;
}

export function RelaySettings({
  serverId,
  openPairing,
}: {
  serverId: string;
  openPairing: () => void;
}) {
  const { t } = useTranslation();
  const { supported, online, client, confirmDialog } = useRelayHost(serverId);
  const [editing, setEditing] = useState(false);
  const query = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 0,
    queryKey: ["devices-relay", serverId],
    enabled: supported && online && !!client,
    queryFn: async () => {
      if (!client) throw new Error("Offline");
      const { relay } = await client.getDaemonStatus({ includeProviders: false });
      if (!relay) throw new Error("Relay status unavailable");
      return relay;
    },
    retry: false,
    refetchInterval: (q) => (q.state.data?.state === "connecting" ? 1000 : 5000),
  });
  const mutation = useMutation({
    mutationFn: async ({ input, impact }: Change) => {
      if (!client) throw new Error("Offline");
      const result = await client.setRelayConfig({ ...input, confirmed: false });
      if (!result.confirmationRequired) return true;
      const off = input.enabled === false;
      const move = impact === "reconnects" ? "reconnects" : "needs_new_invite";
      const message = relayConfirmation(result.relay, off ? "off" : move, t);
      const ok = await confirmDialog({
        title: t(off ? "devices.relay.turnOff.title" : "devices.relay.server.title"),
        message,
        confirmLabel: t(off ? "devices.relay.turnOff.confirm" : "common.actions.save"),
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      });
      if (!ok) return false;
      const final = await client.setRelayConfig({ ...input, confirmed: true });
      if (final.confirmationRequired) throw new Error("Relay change not applied");
      return true;
    },
    onSuccess: (applied) => {
      if (applied) setEditing(false);
    },
    onSettled: () => {
      void query.refetch();
    },
  });
  const { refetch } = query;
  const { mutate } = mutation;
  const refresh = useCallback(() => void refetch(), [refetch]);
  const toggle = useCallback(
    (enabled: boolean) => mutate({ input: { enabled }, impact: "none" }),
    [mutate],
  );
  const edit = useCallback(() => setEditing((v) => !v), []);
  if (!supported)
    return (
      <SettingsDetailRow
        label={t("devices.relay.title")}
        hint={t("devices.relay.hint")}
        onPress={openPairing}
        testID="devices-relay"
      />
    );
  const status = query.data;
  if (!status || !online || query.isError)
    return (
      <SettingsAction
        label={t("devices.relay.title")}
        hint={query.isError || !online ? t("devices.relay.statusError") : undefined}
        actionLabel={t("common.actions.refresh")}
        disabled={!online || query.isFetching}
        onPress={refresh}
      />
    );
  const busy = mutation.isPending;
  const hint = describeRelay(status, t);
  return (
    <>
      <SettingsSwitch
        label={t("devices.relay.title")}
        hint={hint.text}
        value={status.enabled}
        disabled={busy || !!status.lockedBy}
        onValueChange={toggle}
      />
      {status.enabled ? (
        <SettingsDetailRow
          label={t("pairing.device.qrAccessibility")}
          hint={t("devices.relay.hint")}
          onPress={openPairing}
          testID="devices-relay"
        />
      ) : null}
      <SettingsDetailRow
        label={t("devices.relay.server.title")}
        hint={status.endpoint}
        onPress={edit}
      />
      {editing ? (
        <RelayEditor
          key={JSON.stringify([
            status.endpoint,
            status.publicEndpoint,
            status.useTls,
            status.publicUseTls,
          ])}
          status={status}
          busy={busy}
          save={mutation.mutate}
        />
      ) : null}
      {mutation.isError ? <SettingsRow label={t("devices.relay.server.saveError")} /> : null}
    </>
  );
}

function RelayEditor({
  status,
  busy,
  save,
}: {
  status: DaemonRelayStatus;
  busy: boolean;
  save: (change: Change) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(() => savedRelayServerDraft(status));
  const form = describeRelayServerForm(status, draft);
  const custom = form.choice === "custom";
  const input = form.change;
  const changeChoice = useCallback(
    (value: boolean) => setDraft((d) => ({ ...d, choice: value ? "custom" : "default" })),
    [],
  );
  const changeEndpoint = useCallback(
    (endpoint: string) => setDraft((d) => ({ ...d, endpoint })),
    [],
  );
  const changePublic = useCallback(
    (publicEndpoint: string) => setDraft((d) => ({ ...d, publicEndpoint })),
    [],
  );
  const submit = useCallback(() => {
    if (input) save({ input, impact: form.impact });
  }, [input, save, form.impact]);
  return (
    <>
      <SettingsSwitch
        label={t("devices.relay.server.custom")}
        hint={custom ? t("devices.relay.server.customHint") : t("devices.relay.server.defaultHint")}
        disabled={busy || !!form.endpoint.lock}
        value={custom}
        onValueChange={changeChoice}
      />
      {custom ? (
        <>
          <SettingsInput
            label={t("devices.relay.server.endpoint")}
            hint={form.endpoint.lock ? describeRelayLock(form.endpoint.lock.source, t) : undefined}
            disabled={busy || !!form.endpoint.lock}
            initialValue={draft.endpoint}
            onChangeText={changeEndpoint}
          />
          <SettingsInput
            label={t("devices.relay.server.publicEndpoint")}
            hint={
              form.publicEndpoint.lock
                ? describeRelayLock(form.publicEndpoint.lock.source, t)
                : undefined
            }
            disabled={busy || !!form.publicEndpoint.lock}
            initialValue={draft.publicEndpoint}
            onChangeText={changePublic}
          />
        </>
      ) : null}
      <SettingsAction
        label={t("devices.relay.server.title")}
        hint={t("devices.relay.server.encryption")}
        actionLabel={t("common.actions.save")}
        disabled={busy || !input}
        onPress={submit}
      />
    </>
  );
}
