import { openPersonalChat } from "./personal-chat";
import {
  personalConnections,
  type PersonalProvider,
  type PersonalMethod,
} from "@getpaseo/protocol/personal-chat";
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
      {(Object.keys(personalConnections) as PersonalProvider[]).map((provider) => (
        <SettingsSection key={provider} title={personalConnections[provider].vendor}>
          <SettingsCard>
            <PersonalRow provider={provider} />
            {provider === "dot" && <ExistingDotTunnel />}
          </SettingsCard>
        </SettingsSection>
      ))}
    </View>
  );
}
function PersonalRow({ provider }: { provider: PersonalProvider }) {
  const { t } = useTranslation();
  const mac = isElectronRuntimeMac();
  const access = getDesktopHost()?.macControl;
  const preference = mac ? getDesktopHost()?.personalMethod : undefined;
  const { methods, label } = personalConnections[provider];
  const [method, setMethod] = useState<PersonalMethod>("native");
  const [saving, setSaving] = useState(Boolean(preference));
  const [issue, setIssue] = useState(false);
  useEffect(() => {
    if (!preference) return;
    let live = true;
    async function load() {
      if (!preference) return;
      try {
        const saved = await preference({ provider });
        if (live) setMethod(saved);
      } catch {
        if (live) setIssue(true);
      } finally {
        if (live) setSaving(false);
      }
    }
    void load();
    return () => {
      live = false;
    };
  }, [preference, provider]);
  async function select(next: PersonalMethod) {
    if (!preference || saving) return;
    setSaving(true);
    try {
      setMethod(await preference({ provider, method: next }));
      setIssue(false);
      setExpanded(false);
      setState("native");
    } catch {
      setIssue(true);
    } finally {
      setSaving(false);
    }
  }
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
    if (!mac) return web();
    if (!access) {
      setState("unidentified");
      return;
    }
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
  const fallback =
    method === "native" && mac && !["native", "starting", "detected", "opened"].includes(state);
  const hint = method === "cli" ? t("dotLink.cliHint") : t(`dotLink.${state}`);
  const choose: Record<PersonalMethod, () => void> = {
    native: () => void select("native"),
    cli: () => void select("cli"),
  };
  return (
    <>
      <SettingsRow label={label} hint={issue ? t("dotLink.methodError") : hint}>
        {method === "native" && (
          <Button variant="outline" disabled={saving || state === "starting"} onPress={connect}>
            {t("dotLink.openChat")}
          </Button>
        )}
      </SettingsRow>
      {mac && preference && (
        <View style={styles.panel}>
          <View style={styles.row}>
            {methods.map((option) => (
              <Button
                key={option}
                variant={method === option ? "default" : "outline"}
                disabled={saving || state === "starting" || (!issue && method === option)}
                onPress={choose[option]}
              >
                {option === "cli" ? "CLI" : t("dotLink.nativeMethod")}
              </Button>
            ))}
          </View>
        </View>
      )}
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
