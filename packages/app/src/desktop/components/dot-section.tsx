import { openPersonalChat } from "./personal-chat";
import type { PersonalProvider } from "@getpaseo/protocol/personal-chat";
import { useCallback, useEffect, useState, useRef } from "react";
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
  return (
    <View style={styles.groups}>
      <Text style={styles.help}>{t("dotLink.sharedGuide")}</Text>
      <SettingsSection title="OpenAI">
        <SettingsCard>
          <PersonalRow provider="dot" />
          <ExistingDotTunnel />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Anthropic">
        <SettingsCard>
          <PersonalRow provider="duet" />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
function PersonalRow({ provider }: { provider: PersonalProvider }) {
  const { t } = useTranslation();
  const mac = isElectronRuntimeMac();
  const access = getDesktopHost()?.macControl;
  const [state, setState] = useState<
    | "shared"
    | "starting"
    | "opened"
    | "noCoordinator"
    | "failed"
    | "native"
    | "detected"
    | "blocked"
    | "unidentified"
    | "sleeping"
    | "access"
    | "paused"
    | "ambiguous"
  >(mac ? "native" : "shared");
  const [expanded, setExpanded] = useState(false);
  const web = useCallback(async () => {
    setState("starting");
    try {
      setState(await openPersonalChat(provider));
    } catch {
      setState("failed");
    }
  }, [provider]);
  const connect = useCallback(async () => {
    if (!mac || !access) return web();
    setState("starting");
    try {
      const result = (await access(provider === "dot" ? "open-dot" : "open-duet"))?.[provider];
      const states = {
        ready: "detected",
        minimized: "sleeping",
        access: "access",
        paused: "paused",
        dialog: "blocked",
        ambiguous: "ambiguous",
        missing: "unidentified",
      } as const;
      setExpanded(result === "access");
      setState(result ? states[result] : "unidentified");
    } catch {
      setState("unidentified");
    }
  }, [access, mac, provider, web]);
  const toggle = useCallback(() => setExpanded((v) => !v), []);
  const fallback = mac && !["native", "starting", "detected", "opened"].includes(state);
  return (
    <>
      <SettingsRow
        label={provider === "dot" ? "ChatGPT Dot" : "Claude Duet"}
        hint={t(`dotLink.${state}`)}
      >
        <Button variant="outline" disabled={state === "starting"} onPress={connect}>
          {t("dotLink.openChat")}
        </Button>
      </SettingsRow>
      {fallback && (
        <View style={styles.panel}>
          {state === "access" && (
            <Button variant="outline" onPress={toggle}>
              {expanded ? t("dotLink.close") : t("macControl.title")}
            </Button>
          )}
          <Button variant="outline" onPress={web}>
            {t("dotLink.browser")}
          </Button>
        </View>
      )}
      {expanded && state === "access" && <MacControlSection />}
    </>
  );
}
function ExistingDotTunnel() {
  const { t } = useTranslation();
  const api = getDesktopHost()?.dotLink;
  type Action = Parameters<NonNullable<typeof api>>[0];
  const [state, setState] = useState<Awaited<ReturnType<NonNullable<typeof api>>>>("starting");
  const [busy, setBusy] = useState(false);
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
    try {
      const next = await api(input);
      setState(next);
      if (input.action === "pair" && next === "online") setCopied(true);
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
    pair: () => void run({ action: "pair" }),
    plugins: () => void run({ action: "plugins" }),
  };
  if (!api || state === "off" || state === "starting") return null;
  return (
    <>
      <SettingsRow label={t("dotLink.tunnel")} hint={t(`dotLink.${state}`)}>
        <Button disabled={busy} variant="outline" onPress={actions.disconnect}>
          {t("dotLink.remove")}
        </Button>
      </SettingsRow>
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
  help: { fontSize: theme.fontSize.base, lineHeight: 21, color: theme.colors.foregroundMuted },
}));
