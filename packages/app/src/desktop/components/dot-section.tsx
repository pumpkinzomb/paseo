import { useCallback, useEffect, useState, useRef } from "react";
import { FormTextInput as TextInput } from "@/components/ui/form-field";
import { View } from "react-native";
import { AppearanceText as Text } from "@/appearance/text";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { SettingsSection, SettingsCard, SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { getDesktopHost } from "@/desktop/host";

import { MacControlSection } from "./mac-control-section";
import { isElectronRuntimeMac } from "@/desktop/host";

export function DotSection() {
  const { t } = useTranslation();
  const host = getDesktopHost();
  const mac = isElectronRuntimeMac();
  const [expanded, setExpanded] = useState(false);
  const [probe, setProbe] = useState<
    "ready" | "missing" | "access" | "minimized" | "paused" | "unavailable" | "starting"
  >("starting");
  const toggle = useCallback(() => setExpanded((v) => !v), []);
  const access = host?.macControl;
  const check = useCallback(async () => {
    if (!access || !mac) return;
    setProbe("starting");
    try {
      setProbe((await access("duet"))?.duet ?? "unavailable");
    } catch {
      setProbe("unavailable");
    }
  }, [access, mac]);
  useEffect(() => {
    void check();
  }, [check]);
  return (
    <View style={styles.groups}>
      <SettingsSection title="OpenAI">
        <SettingsCard>
          <DotConnection />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Anthropic">
        <SettingsCard>
          <SettingsRow
            label="Claude Duet"
            hint={mac ? t(`dotLink.${probe}`) : t("dotLink.onlyMac")}
          >
            {mac && (
              <Button variant="outline" disabled={probe === "starting"} onPress={check}>
                {t("dotLink.check")}
              </Button>
            )}
          </SettingsRow>
          {mac && probe === "access" && (
            <View style={styles.panel}>
              <Button variant="outline" onPress={toggle}>
                {expanded ? t("dotLink.close") : t("macControl.title")}
              </Button>
            </View>
          )}
        </SettingsCard>
        {expanded && mac && probe === "access" && <MacControlSection />}
      </SettingsSection>
    </View>
  );
}
function DotConnection() {
  const { t } = useTranslation();
  const api = getDesktopHost()?.dotLink;
  type Action = Parameters<NonNullable<typeof api>>[0];
  const [state, setState] = useState<Awaited<ReturnType<NonNullable<typeof api>>>>("starting");
  const [busy, setBusy] = useState(false);
  const [tunnel, setTunnel] = useState("");
  const [reset, setReset] = useState(0);
  const [secret, setSecret] = useState("");
  const [copied, setCopied] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    if (!api) return;
    let done = false;
    const refresh = async () => {
      const seq = generation.current;
      const value = await api({ action: "status" }).catch(() => "error" as const);
      if (!done && seq === generation.current) setState(value);
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => {
      done = true;
      clearInterval(timer);
    };
  }, [api]);
  async function run(input: Action) {
    if (!api || busy) return;
    generation.current++;
    setBusy(true);
    setCopied(false);
    if (input.action === "connect") {
      setSecret("");
      setReset((n) => n + 1);
    }
    try {
      const next = await api(input);
      setState(next);
      if (input.action === "pair" && next === "online") setCopied(true);
      if (input.action === "disconnect") setTunnel("");
    } catch {
      setState("error");
    } finally {
      generation.current++;
      setBusy(false);
    }
  }
  const actions = {
    disconnect: () => void run({ action: "disconnect" }),
    retry: () => void run({ action: "retry" }),
    connect: () => void run({ action: "connect", tunnel, key: secret }),
    keys: () => void run({ action: "keys" }),
    tunnels: () => void run({ action: "tunnels" }),
    pair: () => void run({ action: "pair" }),
    plugins: () => void run({ action: "plugins" }),
  };
  if (!api) return null;
  return (
    <>
      <SettingsRow label="ChatGPT Dot" hint={t(`dotLink.${state}`)}>
        {state !== "off" && state !== "starting" && (
          <Button disabled={busy} variant="outline" onPress={actions.disconnect}>
            {t("dotLink.remove")}
          </Button>
        )}
      </SettingsRow>
      {state === "off" && (
        <View style={styles.panel}>
          <Text style={styles.help}>{t("dotLink.guide")}</Text>
          <View style={styles.row}>
            {(["tunnels", "keys"] as const).map((action) => (
              <Button key={action} disabled={busy} variant="outline" onPress={actions[action]}>
                {t(`dotLink.${action}`)}
              </Button>
            ))}
          </View>
          <TextInput
            style={styles.input}
            accessibilityLabel="Tunnel ID"
            initialValue={tunnel}
            placeholder="tunnel_…"
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={setTunnel}
          />
          <TextInput
            style={styles.input}
            accessibilityLabel="OpenAI Tunnels API key"
            secureTextEntry
            autoComplete="off"
            initialValue=""
            resetKey={reset}
            placeholder="sk-…"
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={setSecret}
          />
          <Button
            disabled={
              busy ||
              !/^tunnel_[A-Za-z0-9_-]{12,128}$/.test(tunnel.trim()) ||
              !/^sk-[a-zA-Z0-9_-]{24,512}$/.test(secret.trim())
            }
            onPress={actions.connect}
          >
            {busy ? t("dotLink.starting") : t("dotLink.connect")}
          </Button>
        </View>
      )}
      {state === "online" && (
        <View style={styles.panel}>
          <Text style={styles.help}>{t("dotLink.next")}</Text>
          <View style={styles.row}>
            {(["plugins", "pair"] as const).map((action) => (
              <Button key={action} disabled={busy} variant="outline" onPress={actions[action]}>
                {action === "pair" && copied ? t("dotLink.copied") : t(`dotLink.${action}`)}
              </Button>
            ))}
          </View>
        </View>
      )}
      {(state === "offline" || state === "error") && (
        <View style={styles.panel}>
          <Button disabled={busy} variant="outline" onPress={actions.retry}>
            {t("dotLink.retry")}
          </Button>
        </View>
      )}
    </>
  );
}
const styles = StyleSheet.create((theme) => ({
  groups: { gap: 24 },
  panel: { padding: 16, gap: 12 },
  row: { flexDirection: "row", gap: 8, flexWrap: "wrap" },
  input: {
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 10,
    padding: 12,
    fontSize: theme.fontSize.base,
  },
  help: { fontSize: theme.fontSize.base, lineHeight: 21, color: theme.colors.foregroundMuted },
}));
