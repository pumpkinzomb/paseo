import { Image } from "react-native";
import nekoLogoAsset from "../../../assets/images/splash-icon.png";

const logoSource = typeof nekoLogoAsset === "string" ? { uri: nekoLogoAsset } : nekoLogoAsset;

interface PaseoLogoProps {
  size?: number;
  /** Retained for icon registry compatibility. The approved mark is not tinted. */
  color?: string;
}

export function PaseoLogo({ size = 64 }: PaseoLogoProps) {
  return (
    <Image
      accessible={false}
      resizeMode="contain"
      source={logoSource}
      style={{ width: size, height: size }}
    />
  );
}
