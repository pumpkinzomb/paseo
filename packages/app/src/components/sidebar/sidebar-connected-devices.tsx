import { useState } from "react";
import { Text, View } from "react-native";
import { MonitorSmartphone } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { ConnectedDevicesView } from "@/devices";
import { useHosts } from "@/runtime/host-runtime";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
} from "@/components/ui/dropdown-menu";
import { SidebarFooterMenuTrigger } from "./sidebar-footer-menu-trigger";

export function SidebarConnectedDevicesContent({ active }: { active: boolean }) {
  const { t } = useTranslation();
  const hosts = useHosts();
  if (!active) return null;
  if (hosts.length === 0) return <Text>{t("connectedDevices.noHosts")}</Text>;
  return (
    <View>
      {hosts.map(({ serverId }) => (
        <ConnectedDevicesView key={serverId} serverId={serverId} />
      ))}
    </View>
  );
}

export function SidebarConnectedDevicesMenu() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <SidebarFooterMenuTrigger
        icon={MonitorSmartphone}
        label={t("connectedDevices.title")}
        menuOpen={open}
        testID="sidebar-devices-trigger"
      />
      <DropdownMenuContent side="top" align="start" offset={8} width={300} scrollable>
        <DropdownMenuLabel>{t("connectedDevices.title")}</DropdownMenuLabel>
        <SidebarConnectedDevicesContent active={open} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
