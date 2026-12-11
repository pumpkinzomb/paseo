import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { TerminalPane } from "@/components/terminal-pane";
import { Button } from "@/components/ui/button";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { startMuseLogin } from "./muse-connect";

const ignore = () => {};
const snapPoints = ["70%"];
const connectStyle = { alignItems: "flex-start", gap: 8 } as const;

export function MuseConnectButton({
  serverId,
  onRefresh,
  visible = true,
  buttonTestID = "provider-muse-connect",
}: {
  serverId: string;
  onRefresh: () => void;
  visible?: boolean;
  buttonTestID?: string;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [terminal, setTerminal] = useState<{ id: string; cwd: string } | null>(null);
  const owned = useRef<{ stop: () => void } | null>(null);
  const owner = useRef<object | null>(null);
  const launching = useRef(false);
  useEffect(() => {
    owner.current = {};
    return () => {
      owner.current = null;
      owned.current?.stop();
      owned.current = null;
    };
  }, []);

  const connect = useCallback(async () => {
    const token = owner.current;
    if (!client || !token || launching.current || owned.current) return;
    launching.current = true;
    setPending(true);
    setError(null);
    try {
      const created = await startMuseLogin(
        client,
        t("settings.providers.detail.museNoWorkspace"),
        t("settings.providers.detail.museLoginFailed"),
      );
      const stop = () => void client.killTerminal(created.id).catch(() => {});
      if (owner.current !== token) {
        stop();
        return;
      }
      owned.current = { stop };
      setTerminal(created);
    } catch (err) {
      if (owner.current === token) {
        setError(
          err instanceof Error ? err.message : t("settings.providers.detail.museLoginFailed"),
        );
      }
    } finally {
      launching.current = false;
      if (owner.current === token) setPending(false);
    }
  }, [client, t]);

  const close = useCallback(() => {
    owned.current?.stop();
    owned.current = null;
    setTerminal(null);
    onRefresh();
  }, [onRefresh]);
  const header = useMemo(() => ({ title: t("settings.providers.detail.museLoginTitle") }), [t]);

  return (
    <>
      {visible ? (
        <View style={connectStyle}>
          <Button
            size="sm"
            variant="outline"
            loading={pending}
            disabled={!client}
            testID={buttonTestID}
            onPress={connect}
          >
            {t("settings.providers.detail.museConnect")}
          </Button>
          {error ? <Text accessibilityRole="alert">{error}</Text> : null}
        </View>
      ) : null}
      {terminal ? (
        <AdaptiveModalSheet
          visible
          header={header}
          onClose={close}
          testID="provider-muse-login"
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
            onTerminalExit={onRefresh}
          />
        </AdaptiveModalSheet>
      ) : null}
    </>
  );
}
