import { Image } from "react-native";
import nekoLogoAsset from "../../../assets/images/splash-icon.png";

const logoSource = typeof nekoLogoAsset === "string" ? { uri: nekoLogoAsset } : nekoLogoAsset;

interface NekoLogoProps {
  size?: number;
  /** Retained for icon registry compatibility. The approved mark is not tinted. */
  color?: string;
}

export function NekoLogo({ size = 64 }: NekoLogoProps) {
  return (
    <Image
      accessible={false}
      resizeMode="contain"
      source={logoSource}
      style={{ width: size, height: size }}
    />
  );
}
