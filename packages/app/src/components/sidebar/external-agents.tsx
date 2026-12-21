import { useMemo, useCallback, useEffect, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import * as Clipboard from "expo-clipboard";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { confirmDialog } from "@/utils/confirm-dialog";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { openExternalUrl } from "@/utils/open-external-url";
import type { ExternalAgentOperation, ExternalAgentSnapshot } from "@getpaseo/protocol/messages";
const labels = {
  codex: "Codex",
  "claude-code": "Claude Code",
  dot: "Dot",
  duet: "Claude Duet",
  "claude-chat": "Claude",
};
type Target = ExternalAgentSnapshot["targets"][number];
type Message = ExternalAgentSnapshot["messages"][number];
type Act = (op: ExternalAgentOperation) => Promise<void>;
const ns = "defaultAssistant.external." as const;
export function ExternalAgents({ serverId, onClose }: { serverId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const [data, set] = useState<ExternalAgentSnapshot>();
  const [busy, setBusy] = useState(false);
  const [error, problem] = useState("");
  const [adding, add] = useState(false);
  const offline = t(ns + "offline");
  const change = useCallback(
    async (op: ExternalAgentOperation) => {
      setBusy(true);
      problem("");
      try {
        const client = getHostRuntimeStore().getClient(serverId);
        if (!client) throw Error(offline);
        const result = await client.manageExternalAgents(op);
        if (getHostRuntimeStore().getClient(serverId) !== client) throw Error(offline);
        set(result);
        add(false);
      } catch (e) {
        problem(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    },
    [serverId, offline],
  );
  useEffect(() => {
    void change({ kind: "list" });
  }, [change]);
  const disconnect = (target: Target) => async () => {
    if (
      await confirmDialog({
        title: t(ns + "remove"),
        message: t(ns + "removeHint", { name: target.name }),
        confirmLabel: t(ns + "remove"),
        cancelLabel: t("leadIdentity.cancel"),
      })
    )
      await change({ kind: "remove", id: target.id });
  };

  const header = useMemo(() => ({ title: t(ns + "title") }), [t]);
  const start = useCallback(() => add(true), []);
  const cancel = useCallback(() => add(false), []);
  const refresh = useCallback(() => void change({ kind: "list" }), [change]);

  return (
    <AdaptiveModalSheet visible onClose={onClose} desktopMaxWidth={520} header={header}>
      <View style={styles.content}>
        <Text style={styles.hint}>{t(ns + "hint")}</Text>
        {error ? (
          <Text selectable style={styles.text}>
            {error}
          </Text>
        ) : null}
        {adding ? (
          <AddTarget change={change} cancel={cancel} busy={busy} />
        ) : (
          <>
            <View style={styles.row}>
              <Button disabled={busy || !data} onPress={start}>
                {t(ns + "add")}
              </Button>
              <Button variant="outline" disabled={busy} onPress={refresh}>
                {t(ns + "refresh")}
              </Button>
            </View>
            {data?.targets.map((target) => (
              <View style={styles.card} key={target.id}>
                <Text style={styles.text}>
                  {target.name} · {labels[target.provider]}
                </Text>
                <Text selectable style={styles.hint}>
                  {target.address || t(ns + "channel")}
                </Text>
                {target.sender ? (
                  <Text selectable style={styles.hint}>
                    {target.sender}
                  </Text>
                ) : null}
                {target.setup ? (
                  <Text selectable style={styles.text}>
                    {target.setup}
                  </Text>
                ) : null}
                {data.messages
                  .filter((m) => m.target === target.id)
                  .slice(0, 3)
                  .map((msg) => (
                    <MessageCard
                      key={msg.id}
                      target={target}
                      msg={msg}
                      change={change}
                      busy={busy}
                    />
                  ))}
                <Button size="sm" variant="outline" disabled={busy} onPress={disconnect(target)}>
                  {t(ns + "remove")}
                </Button>
              </View>
            ))}
          </>
        )}
      </View>
    </AdaptiveModalSheet>
  );
}
function AddTarget({ change, cancel, busy }: { change: Act; cancel: () => void; busy: boolean }) {
  const { t } = useTranslation();
  const [provider, choose] = useState<Target["provider"]>("codex");
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [sender, setSender] = useState("");
  const pick = (key: Target["provider"]) => () => {
    choose(key);
    setAddress("");
    setSender("");
  };

  const relay = provider === "dot" || provider === "duet" ? "tincan:" + provider + "-web" : "";
  const viaRelay = !!relay && address === relay;
  const toggleRelay = useCallback(() => {
    setAddress(viaRelay ? "" : relay);
    setSender("");
  }, [relay, viaRelay]);
  const save = useCallback(
    () =>
      void change({
        kind: "add",
        provider,
        name: name.trim(),
        address: address.trim(),
        sender: sender.trim(),
      }),
    [change, provider, name, address, sender],
  );

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        {(Object.keys(labels) as Target["provider"][]).map((key) => (
          <Button
            key={key}
            size="sm"
            variant={provider === key ? "default" : "outline"}
            disabled={busy}
            onPress={pick(key)}
          >
            {labels[key]}
          </Button>
        ))}
      </View>
      <Field label={t(ns + "name")}>
        <FormTextInput initialValue={name} onChangeText={setName} maxLength={48} editable={!busy} />
      </Field>
      {relay ? (
        <Button
          size="sm"
          variant={viaRelay ? "default" : "outline"}
          onPress={toggleRelay}
          disabled={busy}
        >
          {viaRelay ? "✓ " : ""}Agent Tincan · {relay.slice(7)}
        </Button>
      ) : null}
      {viaRelay || provider === "claude-code" ? (
        <Text style={styles.hint}>{t(ns + (viaRelay ? "relay" : "channel"))}</Text>
      ) : (
        <Field label={t(ns + provider)}>
          <FormTextInput
            key={provider}
            initialValue={address}
            onChangeText={setAddress}
            editable={!busy}
            autoCapitalize="none"
          />
        </Field>
      )}
      {provider === "dot" && !viaRelay ? (
        <Field label={t(ns + "sender")}>
          <FormTextInput
            initialValue={sender}
            onChangeText={setSender}
            editable={!busy}
            autoCapitalize="none"
          />
        </Field>
      ) : null}
      <View style={styles.row}>
        <Button
          disabled={
            busy ||
            !name.trim() ||
            (provider !== "claude-code" && !address.trim()) ||
            (provider === "dot" && !viaRelay && !sender.trim())
          }
          onPress={save}
        >
          {t("leadIdentity.save")}
        </Button>
        <Button disabled={busy} variant="outline" onPress={cancel}>
          {t("leadIdentity.cancel")}
        </Button>
      </View>
    </View>
  );
}
function MessageCard({
  target,
  msg,
  change,
  busy,
}: {
  target: Target;
  msg: Message;
  change: Act;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const [reply, setReply] = useState("");
  const open = useCallback(async () => {
    await Clipboard.setStringAsync(msg.text);
    await openExternalUrl(target.address);
  }, [target.address, msg.text]);

  const record = useCallback(
    () => void change({ kind: "resolve", id: msg.id, reply: reply.trim() }),
    [change, msg.id, reply],
  );

  return (
    <View style={styles.content}>
      <Text style={styles.hint}>
        {t(ns + msg.state)} · {new Date(msg.created).toLocaleString()}
      </Text>
      <Text selectable style={styles.text}>
        {msg.text}
      </Text>
      {msg.reply ? (
        <Text selectable style={styles.text}>
          {msg.reply}
        </Text>
      ) : null}
      {msg.state === "manual" && target.address.startsWith("https://claude.ai/") ? (
        <Button size="sm" variant="outline" onPress={open}>
          {t(ns + "open")}
        </Button>
      ) : null}
      {["manual", "accepted", "unknown", "queued"].includes(msg.state) ? (
        <>
          <Field label={t(ns + "reply")}>
            <FormTextInput
              initialValue={reply}
              onChangeText={setReply}
              editable={!busy}
              multiline
              maxLength={8000}
            />
          </Field>
          <Button size="sm" variant="outline" disabled={busy} onPress={record}>
            {t(reply.trim() ? ns + "record" : ns + "close")}
          </Button>
        </>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  content: { padding: theme.spacing[3], gap: theme.spacing[2] },
  card: {
    backgroundColor: theme.colors.surface1,
    padding: theme.spacing[3],
    gap: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  row: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  text: { fontSize: theme.fontSize.base, color: theme.colors.foreground },
  hint: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));
