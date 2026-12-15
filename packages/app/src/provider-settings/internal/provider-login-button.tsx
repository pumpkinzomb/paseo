import Plug from "lucide-react-native/icons/plug";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import { extraMutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { ToolbarButton, paneContentToolbarIconSize } from "@/components/ui/pane-content-toolbar";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { TerminalPane } from "@/components/terminal-pane";
import { Button } from "@/components/ui/button";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { startProviderLogin, type TerminalLoginProvider } from "./provider-login";

const ThemedPlug = withUnistyles(Plug);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ignore = () => {};
const snapPoints = ["70%"];
const connectStyle = { alignItems: "flex-start", gap: 8 } as const;

const row = { flexDirection: "row", flexWrap: "wrap", gap: 8 } as const;
export function OpenCodeLoginButtons({
  serverId,
  onRefresh,
}: {
  serverId: string;
  onRefresh: () => void;
}) {
  return (
    <View style={row}>
      <ProviderLoginButton
        provider="opencode-go"
        serverId={serverId}
        onRefresh={onRefresh}
        buttonTestID="connect-opencode-go"
      />
      <ProviderLoginButton
        provider="openrouter"
        serverId={serverId}
        onRefresh={onRefresh}
        buttonTestID="connect-openrouter"
      />
    </View>
  );
}

function useLoginLabels(provider: TerminalLoginProvider) {
  const { t } = useTranslation();
  const router = provider === "openrouter";
  const name = router ? "OpenRouter" : "OpenCode Go";
  return provider !== "muse"
    ? {
        failed: t("providerUsage.reconnectFailed"),
        noWorkspace:
          t("providerUsage.reconnectManual") +
          (router ? " (opencode auth login openrouter)" : " (opencode auth login opencode)"),
        title: router ? "OpenRouter · API Key" : "OpenCode Console",
        label: name + " · " + (router ? "API Key" : "Console"),
      }
    : {
        failed: t("settings.providers.detail.museLoginFailed"),
        noWorkspace: t("settings.providers.detail.museNoWorkspace"),
        title: t("settings.providers.detail.museLoginTitle"),
        label: t("settings.providers.detail.museConnect"),
      };
}

export function ProviderLoginButton({
  provider = "muse",
  serverId,
  onRefresh,
  visible = true,
  buttonTestID = "provider-muse-connect",
  toolbar,
}: {
  provider?: TerminalLoginProvider;
  serverId: string;
  onRefresh: () => void;
  visible?: boolean;
  buttonTestID?: string;
  toolbar?: { compact: boolean; onError: (message: string | null) => void };
}) {
  const client = useHostRuntimeClient(serverId);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [terminal, setTerminal] = useState<{ id: string; cwd: string } | null>(null);
  const owned = useRef<{ stop: () => void } | null>(null);
  const owner = useRef<object | null>(null);
  const launching = useRef(false);
  const reportToolbarError = toolbar?.onError;
  useEffect(() => {
    owner.current = {};
    return () => {
      owner.current = null;
      owned.current?.stop();
      owned.current = null;
    };
  }, []);

  const isMuse = provider === "muse";
  const { failed, noWorkspace, title, label } = useLoginLabels(provider);
  const connect = useCallback(async () => {
    const token = owner.current;
    if (!client || !token || launching.current || owned.current) return;
    launching.current = true;
    setPending(true);
    setError(null);
    reportToolbarError?.(null);
    try {
      const created = await startProviderLogin(provider, client, noWorkspace, failed);
      const stop = () => void client.killTerminal(created.id).catch(() => {});
      if (owner.current !== token) {
        stop();
        return;
      }
      owned.current = { stop };
      setTerminal(created);
    } catch (err) {
      if (owner.current === token) {
        const message = err instanceof Error ? err.message : failed;
        if (reportToolbarError) reportToolbarError(message);
        else setError(message);
      }
    } finally {
      launching.current = false;
      if (owner.current === token) setPending(false);
    }
  }, [client, reportToolbarError, provider, noWorkspace, failed]);

  const close = useCallback(() => {
    if (!owned.current) return;
    const current = owned.current;
    owned.current = null;
    current.stop();
    setTerminal(null);
    onRefresh();
  }, [onRefresh]);
  const exited = useCallback(() => {
    if (!owned.current) return;
    owned.current = null;
    setTerminal(null);
    onRefresh();
  }, [onRefresh]);
  const header = useMemo(() => ({ title }), [title]);

  const iconSize = paneContentToolbarIconSize(toolbar?.compact ?? false);
  return (
    <>
      {visible && toolbar && (
        <ToolbarButton
          label={label}
          compact={toolbar.compact}
          disabled={!client || pending || Boolean(terminal)}
          onPress={connect}
          testID={buttonTestID}
        >
          {pending ? (
            <ThemedLoadingSpinner size={iconSize} uniProps={extraMutedIconColorMapping} />
          ) : (
            <ThemedPlug size={iconSize} uniProps={extraMutedIconColorMapping} />
          )}
        </ToolbarButton>
      )}
      {visible && !toolbar && (
        <View style={connectStyle}>
          <Button
            size="sm"
            variant="outline"
            loading={pending}
            disabled={!client}
            testID={buttonTestID}
            onPress={connect}
          >
            {label}
          </Button>
          {error ? <Text accessibilityRole="alert">{error}</Text> : null}
        </View>
      )}
      {terminal ? (
        <AdaptiveModalSheet
          visible
          header={header}
          onClose={close}
          testID={isMuse ? "provider-muse-login" : "provider-opencode-login"}
          snapPoints={snapPoints}
          desktopHeight={420}
          scrollable={false}
        >
          <TerminalPane
            serverId={serverId}
            cwd={terminal.cwd}
            terminalId={terminal.id}
            isWorkspaceFocused
            isPaneFocused
            onOpenFileExplorer={ignore}
            onOpenWorkspaceFile={ignore}
            onTerminalExit={isMuse ? onRefresh : exited}
          />
        </AdaptiveModalSheet>
      ) : null}
    </>
  );
}
