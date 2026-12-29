import { NekoLogo } from "@/components/icons/neko-logo";
import { MOBILE_SPLASH_LOGO_SIZE, type StartupSplashLogoProps } from "./shimmer";
export function StartupSplashLogo({ color }: StartupSplashLogoProps) {
  return <NekoLogo size={MOBILE_SPLASH_LOGO_SIZE} color={color} />;
}
