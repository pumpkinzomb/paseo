import type { Theme } from "@/styles/theme";
import {
  contrastRatio,
  desaturateHexColor,
  mixHexColors,
  paintHexOver,
  stepContrast,
} from "@/utils/color";

type GlassColors = Pick<
  Theme["colors"],
  "surfaceWorkspace" | "foreground" | "foregroundMuted" | "accent"
>;
export type ProfileGlassTone = "identity" | "memory";

/** Derive a filled material from the effective theme, including plugin overrides. */
export function profileGlassPalette(colors: GlassColors, tone: ProfileGlassTone) {
  const surface = paintHexOver(colors.surfaceWorkspace, colors.surfaceWorkspace);
  const foreground = paintHexOver(surface, colors.foreground);
  const accent = desaturateHexColor(paintHexOver(surface, colors.accent), 0.5);
  const soul = tone === "identity";
  const neutral = stepContrast(surface, foreground, soul ? 1.12 : 1.23);
  let fill = mixHexColors(neutral, accent, soul ? 0.1 : 0.045);
  // Keep the readable surface relationship even for unusually strong plugin accents.
  const floor = Math.min(7, contrastRatio(surface, foreground));
  for (let i = 0; i < 12 && contrastRatio(fill, foreground) < floor; i++)
    fill = mixHexColors(fill, surface, 0.2);
  const seed = mixHexColors(accent, foreground, soul ? 0.34 : 0.58);
  let reflection = stepContrast(fill, seed, soul ? 2.65 : 2.45);
  for (
    let i = 0;
    i < 12 && contrastRatio(mixHexColors(fill, reflection, 0.5), foreground) < 4.75;
    i++
  )
    reflection = mixHexColors(reflection, fill, 0.2);
  // The fixed scrim limits all overlapping glass highlights below this conservative peak.
  const peak = mixHexColors(fill, reflection, 0.5);
  const muted = paintHexOver(fill, colors.foregroundMuted);
  const secondary = contrastRatio(muted, peak) >= 5.2 ? muted : stepContrast(peak, foreground, 5.2);
  return { fill, reflection, peak, secondary };
}
