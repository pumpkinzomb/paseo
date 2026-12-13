import Plus from "lucide-react-native/icons/plus";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useProviderInstallation } from "@/components/provider-installation";
import { SettingsAddRow, SettingsCard, SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { createCardRowGeometry } from "@/components/ui/control-geometry";
import { buildProviderDefinitions } from "@/utils/provider-definitions";
import { readProviderInventory } from "@/utils/provider-settings-inventory";
import { AddProviderSheet } from "./add-provider-sheet";
import { useProviderConfigActions, type ProviderEntry } from "./provider-config";
import { ProviderGlyph } from "./provider-glyph";
import { ProviderNotice } from "./provider-notice";
import { ProviderRow } from "./provider-row";
import { readRowSummary } from "./row-summary";
import type { ProviderSheetFrame } from "./sheet-frame";

export interface ProviderListProps {
  serverId: string;
  /** Opens a provider's detail wherever the host shows it: a Settings page or a sheet. */
  onOpenProvider: (providerId: string) => void;
  /** Where the sheets the list opens sit. Defaults to a sheet over the current screen. */
  sheetFrame?: ProviderSheetFrame;
}

/** The host's providers, each saying how it is, and the way to add one. */
export function ProviderList({ serverId, onOpenProvider, sheetFrame }: ProviderListProps) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(serverId) && serverId.length > 0;
  const { entries, isLoading } = useProvidersSnapshot(serverId);
  const { setEnabled, togglingProviderId } = useProviderConfigActions(serverId);
  const { config } = useDaemonConfig(serverId);
  const definitions = useMemo(
    () => new Map(buildProviderDefinitions(entries).map((definition) => [definition.id, definition])),
    [entries],
  );
  const entriesById = useMemo(
    () => new Map(entries?.map((entry) => [entry.provider, entry])),
    [entries],
  );
  const inventory = useMemo(
    () => readProviderInventory(entries ?? [], config?.providers),
    [entries, config?.providers],
  );
  const renderProvider = (providerId: string) => {
    const entry = entriesById.get(providerId);
    const definition = definitions.get(providerId);
    if (!entry || !definition) return null;
    return (
      <ListedProvider
        key={providerId}
        serverId={serverId}
        entry={entry}
        label={definition.label}
        toggling={togglingProviderId === providerId}
        onOpen={onOpenProvider}
        onToggle={setEnabled}
      />
    );
  };
  const [adding, setAdding] = useState(false);
  const openAdd = useCallback(() => setAdding(true), []);
  const closeAdd = useCallback(() => setAdding(false), []);
  const handleAdded = useCallback(
    (providerId: string) => {
      setAdding(false);
      onOpenProvider(providerId);
    },
    [onOpenProvider],
  );

  const addButton = useMemo(
    () =>
      isConnected ? (
        <Button
          variant="ghost"
          leftIcon={Plus}
          onPress={openAdd}
          accessibilityLabel={t("settings.providers.addProvider")}
          testID="provider-list-add"
        >
          {t("settings.providers.list.add")}
        </Button>
      ) : null,
    [isConnected, openAdd, t],
  );

  let body: React.ReactNode;
  if (!isConnected) {
    body = <ProviderNotice message={t("settings.providers.unavailable")} />;
  } else if (isLoading) {
    body = <ProviderRowsSkeleton />;
  } else {
    body = (
      <SettingsCard testID="provider-list">
        {inventory.map(({ providerId, profileIds }) => (
          <View key={JSON.stringify([serverId, providerId])} testID={"provider-group-" + providerId}>
            {renderProvider(providerId)}
            {profileIds.length > 0 ? (
              <ProviderProfiles
                providerId={providerId}
                label={definitions.get(providerId)?.label ?? providerId}
                count={profileIds.length}
              >
                {profileIds.map(renderProvider)}
              </ProviderProfiles>
            ) : null}
          </View>
        ))}
        <SettingsAddRow
          label={t("settings.providers.addProvider")}
          onPress={openAdd}
          testID="provider-list-add-row"
        />
      </SettingsCard>
    );
  }

  return (
    <>
      <SettingsSection
        title={t("settings.providers.title")}
        trailing={addButton}
        testID="host-page-providers-card"
      >
        {body}
      </SettingsSection>
      {isConnected ? (
        <AddProviderSheet
          serverId={serverId}
          visible={adding}
          onClose={closeAdd}
          onAdded={handleAdded}
          frame={sheetFrame}
        />
      ) : null}
    </>
  );
}

function ProviderProfiles({
  providerId,
  label,
  count,
  children,
}: {
  providerId: string;
  label: string;
  count: number;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  return (
    <View style={styles.profiles}>
      <Button
        variant="ghost"
        onPress={toggle}
        accessibilityState={{ expanded }}
        testID={"provider-profiles-" + providerId}
      >
        {label} · {t("modelSelector.profiles")} ({count})
      </Button>
      {expanded ? children : null}
    </View>
  );
}

/** A row reads its provider's installation itself; the detail shares the same requests. */
function ListedProvider({
  serverId,
  entry,
  label,
  toggling,
  onOpen,
  onToggle,
}: {
  serverId: string;
  entry: ProviderEntry;
  label: string;
  toggling: boolean;
  onOpen: (provider: string) => void;
  onToggle: (provider: string, enabled: boolean) => void;
}) {
  const installation = useProviderInstallation({
    serverId,
    provider: entry.provider,
    visible: true,
  });
  const icon = useMemo(
    () => <ProviderGlyph serverId={serverId} provider={entry.provider} />,
    [entry.provider, serverId],
  );
  return (
    <ProviderRow
      provider={entry.provider}
      label={label}
      icon={icon}
      summary={readRowSummary(entry, installation)}
      enabled={entry.enabled}
      toggling={toggling}
      onOpen={onOpen}
      onToggle={onToggle}
    />
  );
}

const SKELETON_ROW_KEYS = [0, 1, 2, 3].map((index) => `provider-skeleton-row-${index}`);

function ProviderRowsSkeleton() {
  const { t } = useTranslation();
  const pulse = useSkeletonPulse();
  return (
    <View accessibilityLabel={t("settings.providers.loading")}>
      <SettingsCard testID="providers-skeleton">
        {SKELETON_ROW_KEYS.map((key) => (
          <View key={key} style={styles.skeletonRow}>
            <View style={styles.skeletonContent}>
              <SkeletonPulse pulse={pulse} style={styles.skeletonIcon} />
              <SkeletonPulse pulse={pulse} style={styles.skeletonTitle} />
            </View>
            <SkeletonPulse pulse={pulse} style={styles.skeletonSwitch} />
          </View>
        ))}
      </SettingsCard>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  profiles: { paddingLeft: theme.spacing[4] },
  skeletonRow: createCardRowGeometry(theme),
  skeletonContent: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  skeletonIcon: {
    width: 16,
    height: 16,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  skeletonTitle: {
    width: 160,
    height: 12,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  skeletonSwitch: {
    width: 36,
    height: 20,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
  },
}));
