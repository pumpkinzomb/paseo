import { describe, expect, it } from "vitest";
import { REGISTERED_THEMES } from "@/styles/theme";
import { buildPluginTheme } from "@/plugins/themes/palette";
import { contrastRatio } from "@/utils/color";
import { profileGlassPalette } from "./profile-glass-palette";

const plugins = [
  buildPluginTheme({
    id: "test-warm",
    name: "Warm custom",
    appearance: "light",
    colors: {
      background: "#fff6ee",
      foreground: "#36251f",
      raised: "#efe0d3",
      control: "#dfc8b7",
      border: "#c8a994",
      accent: "#a44d25",
      mutedForeground: "#756459",
      ring: "#a44d25",
    },
  }),
  buildPluginTheme({
    id: "test-cool",
    name: "Cool custom",
    appearance: "dark",
    colors: {
      background: "#102324",
      foreground: "#dfeded",
      raised: "#1b3536",
      control: "#29494a",
      border: "#3b595a",
      accent: "#75c5be",
      mutedForeground: "#a0b8b6",
      ring: "#75c5be",
    },
  }),
];
describe.each([
  ...Object.entries(REGISTERED_THEMES),
  ...plugins.map((theme, i) => ["plugin-" + i, theme] as const),
])("glass in %s", (_name, theme) => {
  it("fills both materials and keeps text readable throughout the bounded reflection", () => {
    const a = profileGlassPalette(theme.colors, "identity");
    const b = profileGlassPalette(theme.colors, "memory");
    expect(a.fill).not.toBe(b.fill);
    for (const palette of [a, b]) {
      expect(palette.fill).toMatch(/^#[0-9a-f]{6}$/);
      expect(palette.fill).not.toBe(theme.colors.surfaceWorkspace);
      for (const bg of [palette.fill, palette.peak]) {
        expect(contrastRatio(theme.colors.foreground, bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(palette.secondary, bg)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
it("keeps an achromatic runtime palette achromatic and responds to token changes", () => {
  const colors = {
    surfaceWorkspace: "#080808",
    foreground: "#eeeeee",
    foregroundMuted: "#aaaaaa",
    accent: "#bbbbbb",
  };
  for (const tone of ["identity", "memory"] as const) {
    const material = profileGlassPalette(colors, tone);
    for (const color of [material.fill, material.reflection]) {
      expect(color.slice(1, 3)).toBe(color.slice(3, 5));
      expect(color.slice(3, 5)).toBe(color.slice(5, 7));
    }
    expect(profileGlassPalette({ ...colors, accent: "#aa6622" }, tone).fill).not.toBe(
      material.fill,
    );
  }
});
