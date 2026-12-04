import { Image } from "react-native";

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
      source={require("../../../assets/images/splash-icon.png")}
      style={{ width: size, height: size }}
    />
  );
}
