import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import type { AvatarCanvasProps } from "./canvas-props";
export function AvatarCanvas({ settingsControl }: AvatarCanvasProps) {
  const { t } = useTranslation();
  return (
    <View>
      <Text>{t("avatar.nativeUnavailable")}</Text>
      {settingsControl}
    </View>
  );
}
