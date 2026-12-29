import { NekoLogo } from "@/components/icons/neko-logo";
import { DESKTOP_SPLASH_LOGO_SIZE, type StartupSplashLogoProps } from "./shimmer";
export function StartupSplashLogo({ color }: StartupSplashLogoProps) {
  return <NekoLogo size={DESKTOP_SPLASH_LOGO_SIZE} color={color} />;
}
