// A standalone picker must not import renderer styles or accept CSS from IPC.
// Keep only opaque, canonical RGB values. Flatten translucent plugin tokens
// against their parent surface before measuring contrast.
function rgb(hex: string) {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

function color(value: unknown, base: string): string {
  if (typeof value !== "string" || !/^#(?:[\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i.test(value))
    return base;
  if (value.length === 4) return "#" + value.slice(1).replace(/./g, "$&$&");
  if (value.length === 7) return value;
  const alpha = parseInt(value.slice(7), 16) / 255;
  const under = rgb(base);
  return (
    "#" +
    rgb(value)
      .map((v, i) =>
        Math.round(v * alpha + under[i]! * (1 - alpha))
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}

function luminance(hex: string) {
  const [r, g, b] = rgb(hex).map((v) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function readable(background: string, ...choices: string[]) {
  const base = luminance(background) + 0.05;
  for (const choice of choices) {
    const ratio = (luminance(choice) + 0.05) / base;
    if (Math.max(ratio, 1 / ratio) >= 4.5) return choice;
  }
  return base > Math.sqrt(0.0525) ? "#000000" : "#ffffff";
}

export function pickerThemeCss(input: unknown) {
  const t = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const scheme = t.scheme === "dark" ? "dark" : "light";
  const bg = color(t.surface0, scheme === "dark" ? "#18181b" : "#ffffff");
  const surface = color(t.surface1, bg);
  const fg = readable(bg, color(t.foreground, bg));
  const row = readable(surface, fg);
  const muted = color(t.foregroundMuted, bg);
  const accent = color(t.accent, fg);
  const bright = color(t.accentBright, accent);
  const ink = readable(accent, color(t.accentForeground, bg));
  return [
    "color-scheme:" + scheme,
    "--bg:" + bg,
    "--surface:" + surface,
    "--line:" + color(t.border, muted),
    "--fg:" + fg,
    "--row:" + row,
    "--muted:" + readable(bg, muted, fg),
    "--description:" + readable(surface, muted, row),
    "--accent:" + accent,
    "--ink:" + ink,
    "--link:" + readable(bg, accent, bright, fg),
    "--focus:" + readable(surface, accent, bright, row),
  ].join(";");
}
