import { useCallback, useMemo, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { AppearanceText as Text } from "@/appearance/text";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";

import ArrowUpRight from "lucide-react-native/icons/arrow-up-right";
import Check from "lucide-react-native/icons/check";

import { SettingsSection, SettingsCard, SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { NekoLogo } from "@/components/icons/neko-logo";
import { getDesktopHost, type MacAccessState } from "@/desktop/host";

const Ready = withUnistyles(Check, (theme) => ({
  color: theme.colors.statusSuccess,
  size: theme.iconSize.sm,
}));
const grab = { cursor: "grab", maxWidth: "100%" } as const;
function Guide({ onDrag }: { onDrag: React.DragEventHandler<HTMLDivElement> }) {
  const { t } = useTranslation();
  return (
    <View style={styles.guide}>
      <div draggable onDragStart={onDrag} title={t("macControl.drag")} style={grab}>
        <View style={styles.source}>
          <NekoLogo size={32} />
          <Text style={styles.name}>Neko Agent</Text>
          <svg width="14" height="16" aria-hidden="true" opacity="0.75">
            {[4, 10].flatMap((x) =>
              [3, 8, 13].map((y) => (
                <circle key={x + "-" + y} cx={x} cy={y} r="1.35" fill="#94949b" />
              )),
            )}
          </svg>
        </View>
      </div>
      <Text style={styles.help}>{t("macControl.drag")}</Text>
    </View>
  );
}
const dialogStyle = {
  outline: "none",
  background: "transparent",
  padding: 0,
  border: 0,
  width: 414,
  maxWidth: "calc(100vw - 32px)",
  borderRadius: 20,
  boxShadow: "0 18px 70px #0003, 0 2px 10px #0001",
} as const;
function Setup({
  children,
  onCancel,
  title,
}: {
  children: React.ReactNode;
  onCancel: () => void;
  title: string;
}) {
  const dismiss = useCallback(
    (event: React.SyntheticEvent) => {
      event.preventDefault();
      onCancel();
    },
    [onCancel],
  );
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    dialog?.focus();
    return () => dialog?.close();
  }, []);
  return (
    <dialog ref={ref} aria-label={title} onCancel={dismiss} style={dialogStyle}>
      <View style={styles.setup}>{children}</View>
    </dialog>
  );
}
function useAccess() {
  const [state, setState] = useState<MacAccessState>();
  const [error, showError] = useState(false);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const run = useCallback(
    async (
      action:
        | "status"
        | "allow"
        | "cancel"
        | "drag"
        | "screen"
        | "open"
        | "revoke"
        | "revoke-dot"
        | "revoke-claude",
      id?: string,
    ) => {
      const bridge = getDesktopHost()?.macControl;
      if (!bridge) {
        showError(true);
        return;
      }
      const change = ["allow", "cancel", "revoke", "revoke-dot", "revoke-claude"].includes(action);
      const order = ++seq.current;
      if (change) setBusy(true);
      try {
        const result = await bridge(action, id);
        if (order === seq.current && result) {
          setState(result);
          showError(false);
        }
      } catch {
        if (order === seq.current) showError(true);
      } finally {
        if (change) setBusy(false);
      }
    },
    [],
  );
  useEffect(() => {
    const refresh = () => void run("status");
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
    };
  }, [run]);
  useEffect(() => {
    if (busy || error || !state?.requestId) return;
    const timer = setInterval(() => {
      if (!document.hidden) void run("status");
    }, 2200);
    return () => clearInterval(timer);
  }, [state, busy, error, run]);
  const request = state?.requestId;
  const refreshNow = useCallback(() => void run("status"), [run]);
  const openSettings = useCallback(() => {
    void run("open");
  }, [run]);
  const screenSettings = useCallback(() => void run("screen"), [run]);
  const approve = useCallback(() => void run("allow", request), [run, request]);
  const cancel = useCallback(() => void run("cancel", request), [run, request]);
  const revoke = useCallback(() => void run("revoke"), [run]);
  const revokeDot = useCallback(() => void run("revoke-dot"), [run]);
  const revokeClaude = useCallback(() => void run("revoke-claude"), [run]);
  const drag = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      void run("drag");
    },
    [run],
  );
  return {
    screenSettings,
    state,
    refreshNow,
    revoke,
    revokeDot,
    revokeClaude,
    drag,
    cancel,
    busy,
    approve,
    openSettings,
    error,
  };
}
export function MacControlSection() {
  const { t } = useTranslation();
  const controls = useAccess();
  const { state, refreshNow, busy, openSettings, drag, error } = controls;
  const refreshButton = useMemo(
    () => (
      <Button variant="ghost" disabled={busy} onPress={refreshNow}>
        {t("settings.permissions.refresh")}
      </Button>
    ),
    [t, busy, refreshNow],
  );
  const ok = (
    <View style={styles.ok}>
      <Ready />
      <Text style={styles.success}>{t("settings.permissions.actions.granted")}</Text>
    </View>
  );
  const showGuide = state && !state.accessibility;

  if (state?.requestId) return <PermissionSetup state={state} controls={controls} />;
  return (
    <SettingsSection title={t("macControl.title")} trailing={refreshButton}>
      <SettingsCard>
        <View>
          <SettingsRow label={t("macControl.access")} hint={t("macControl.why")}>
            {state?.accessibility ? (
              ok
            ) : (
              <Button
                variant="outline"
                disabled={!state}
                leftIcon={ArrowUpRight}
                onPress={openSettings}
              >
                {t("macControl.open")}
              </Button>
            )}
          </SettingsRow>
          {showGuide ? <Guide onDrag={drag} /> : null}
        </View>
        {state?.captureAvailable ? (
          <SettingsRow label={t("macControl.screen")} hint={t("macControl.screenHint")}>
            {state.screen ? (
              ok
            ) : (
              <Button variant="outline" leftIcon={ArrowUpRight} onPress={controls.screenSettings}>
                {t("macControl.open")}
              </Button>
            )}
          </SettingsRow>
        ) : null}
        <GrantedApps controls={controls} />
        {error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {t("macControl.error")}
          </Text>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function GrantedApps({ controls }: { controls: ReturnType<typeof useAccess> }) {
  const { t } = useTranslation();
  const { state, busy, revoke } = controls;
  const mac = state?.desktop;
  return (
    <>
      {" "}
      {!mac && state?.dotGranted ? (
        <SettingsRow label="ChatGPT Dot" hint={t("macControl.dot")}>
          <Button variant="outline" disabled={busy} onPress={controls.revokeDot}>
            {t("macControl.revoke")}
          </Button>
        </SettingsRow>
      ) : null}
      {state && (state.desktop || state.claude) ? (
        <SettingsRow
          label={mac ? t("macControl.coordinator") : "Claude · Duet"}
          hint={mac ? t("macControl.full") : t("macControl.chat")}
        >
          <Button variant="outline" disabled={busy} onPress={mac ? revoke : controls.revokeClaude}>
            {t("macControl.revoke")}
          </Button>
        </SettingsRow>
      ) : null}
    </>
  );
}

function PermissionSetup({
  state,
  controls,
}: {
  state: MacAccessState;
  controls: ReturnType<typeof useAccess>;
}) {
  const { t } = useTranslation();
  const { drag, cancel, busy, approve, openSettings, error } = controls;
  const showGuide = !state.accessibility;
  const mac = state.scope === "mac";
  const dot = state.scope === "dot";
  const appName = dot ? "ChatGPT Dot" : "Claude · Duet";
  const scopeTitle = mac ? t("macControl.coordinator") : appName;
  const title = showGuide ? t("macControl.setup") : scopeTitle;
  const appDetails = dot ? t("macControl.dot") : t("macControl.chat");
  const details = mac ? t("macControl.full") : appDetails;
  return (
    <Setup title={title} onCancel={cancel}>
      {showGuide ? null : <NekoLogo size={52} />}
      <Text style={styles.heading}>{title}</Text>
      <Text style={styles.body}>{showGuide ? t("macControl.why") : details}</Text>
      {showGuide ? <Guide onDrag={drag} /> : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {t("macControl.error")}
        </Text>
      ) : null}
      <View style={styles.actions}>
        <Button variant="ghost" disabled={busy} onPress={cancel}>
          {t("leadIdentity.cancel")}
        </Button>
        {showGuide ? (
          <Button
            style={styles.primary}
            textStyle={styles.primaryText}
            disabled={busy}
            onPress={openSettings}
          >
            {t("macControl.open")}
          </Button>
        ) : (
          <Button
            style={styles.primary}
            textStyle={styles.primaryText}
            disabled={busy}
            onPress={approve}
          >
            {t("macControl.allow")}
          </Button>
        )}
      </View>
    </Setup>
  );
}
const styles = StyleSheet.create((theme) => ({
  setup: {
    backgroundColor: theme.colors.surface1,
    padding: 26,
    alignItems: "flex-start",
    borderRadius: 20,
    gap: 10,
  },
  primary: {
    backgroundColor: theme.colors.foreground,
    borderColor: theme.colors.foreground,
    minHeight: 36,
  },
  primaryText: { color: theme.colors.surface1, fontWeight: "600" },
  heading: {
    fontSize: 20,
    fontWeight: "600",
    letterSpacing: -0.45,
    color: theme.colors.foreground,
    marginTop: 4,
  },
  body: { fontSize: theme.fontSize.base, lineHeight: 21, color: theme.colors.foregroundMuted },
  guide: {
    paddingVertical: 12,
    paddingHorizontal: 16,
    gap: 12,
    alignItems: "center",
    alignSelf: "stretch",
  },
  source: {
    pointerEvents: "none",
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    padding: 10,
    paddingEnd: 14,
    borderRadius: 14,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  name: {
    fontSize: theme.fontSize.base,
    fontWeight: "500",
    color: theme.colors.foreground,
    marginEnd: 24,
    flexShrink: 1,
  },
  help: {
    fontSize: theme.fontSize.sm,
    lineHeight: 18,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
  ok: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  success: { fontSize: theme.fontSize.sm, color: theme.colors.statusSuccess },
  actions: {
    marginTop: 12,
    alignSelf: "stretch",
    justifyContent: "flex-end",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
  error: {
    color: theme.colors.statusDanger,
    padding: theme.spacing[4],
    fontSize: theme.fontSize.sm,
  },
}));
