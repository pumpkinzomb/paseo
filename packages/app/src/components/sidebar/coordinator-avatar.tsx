import type { ReactNode } from "react";
import { Image, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AvatarCanvas } from "@/avatar/canvas";
import { useAvatarBinding } from "@/avatar/use-avatar-binding";
import { sunnyAssets } from "@/avatar/assets.web";
interface Target {
  serverId: string;
  workspaceId?: string | null;
  settingsControl: ReactNode;
  anchor: string;
  agentId: string;
}
const portrait = { uri: sunnyAssets.portrait };
function Portrait() {
  return <Image source={portrait} style={styles.face} accessible={false} />;
}
export function CoordinatorAvatar(props: Target) {
  return (
    <View style={styles.stage} testID="coordinator-avatar">
      {props.workspaceId ? <Bound {...props} workspaceId={props.workspaceId} /> : <Portrait />}
    </View>
  );
}
function Bound({
  serverId,
  workspaceId,
  anchor,
  agentId,
  settingsControl,
}: Target & { workspaceId: string }) {
  const { scope, phase, expressionsSupported, presenceSupported, targetLive } = useAvatarBinding(
    serverId,
    workspaceId,
    anchor,
  );
  if (!scope || scope.serverId !== serverId || scope.agentId !== agentId) return <Portrait />;
  return (
    <AvatarCanvas
      key={JSON.stringify([scope.ownerKey, scope.agentId])}
      settingsControl={settingsControl}
      scope={scope}
      phase={phase}
      expressionsSupported={expressionsSupported && targetLive}
      presenceSupported={presenceSupported && targetLive}
    />
  );
}
export const coordinatorPortraitHeight = 286;
const styles = StyleSheet.create({
  stage: {
    width: "100%",
    aspectRatio: 304 / coordinatorPortraitHeight,
    overflow: "hidden",
    backgroundColor: "#050708",
    justifyContent: "center",
  },
  face: { width: "100%", height: "100%", resizeMode: "contain" },
});
