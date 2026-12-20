// Build UI assets from the approved master. Package identifiers are unrelated.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const sharp = require("sharp");
const source = path.join(root, "packages/desktop/assets/neko-agent/master.png");
const target = path.join(root, "packages/app/assets/images");
const cat = (size) => sharp(source).resize(size, size, { fit: "contain" });
const write = (image, name) => image.png().toFile(path.join(target, name));

await write(cat(1024).flatten({ background: "#151820" }), "icon.png");
await write(cat(512), "splash-icon.png");
await write(
  cat(640).extend({ top: 192, bottom: 192, left: 192, right: 192, background: "transparent" }),
  "android-icon-foreground.png",
);
const pixels = await cat(128).ensureAlpha().raw().toBuffer();
for (let i = 0; i < pixels.length; i += 4) {
  const luminance = 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
  const mask = Math.round(pixels[i + 3] * Math.min(1, Math.max(0, (luminance - 88) / 66)));
  pixels[i] = pixels[i + 1] = pixels[i + 2] = 255;
  pixels[i + 3] = mask;
}
const mask = await sharp(pixels, { raw: { width: 128, height: 128, channels: 4 } })
  .trim()
  .png()
  .toBuffer();
await write(
  sharp(mask).resize(96, 96, {
    fit: "contain",
    background: "transparent",
  }),
  "notification-icon.png",
);

const statusDots = { running: "#22c55e", attention: "#fbbf24" };
for (const scheme of ["dark", "light"]) {
  for (const state of ["none", "running", "attention"]) {
    const icon = cat(64);
    if (state !== "none") {
      const mark = Buffer.from(
        `<svg width="64" height="64"><circle cx="51" cy="51" r="11" fill="${statusDots[state]}" stroke="#11151c" stroke-width="4"/></svg>`,
      );
      icon.composite([{ input: mark }]);
    }
    await write(icon, `favicon-${scheme}${state === "none" ? "" : `-${state}`}.png`);
  }
}
await write(cat(64), "favicon.png");

// Project icon discovery also reads the touch icon. Keep it below its 32 KiB limit.
const web = path.join(root, "packages/app/public");
const webIcon = (image, name) =>
  image.png({ palette: true, colours: 256 }).toFile(path.join(web, name));
const background = "#151820";
await webIcon(cat(180).flatten({ background }), "apple-touch-icon.png");
for (const size of [192, 512]) {
  await webIcon(cat(size), `pwa-icon-${size}.png`);
  const pad = Math.round(size * 0.15);
  const safe = cat(size - pad * 2)
    .flatten({ background })
    .extend({ top: pad, bottom: pad, left: pad, right: pad, background });
  await webIcon(safe, `pwa-icon-maskable-${size}.png`);
}

// Ship the same artwork to Linux, Windows and the macOS fallback icon.
const desktop = path.dirname(source);
await cat(512).png().toFile(path.join(desktop, "icon.png"));
const { writeFile, mkdtemp, rm } = await import("node:fs/promises");
const sizes = [16, 24, 32, 48, 64, 128, 256];
const entries = await Promise.all(sizes.map((size) => cat(size).png().toBuffer()));
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
for (const [i, entry] of entries.entries()) {
  const pos = 6 + i * 16;
  header[pos] = header[pos + 1] = sizes[i] % 256;
  header.writeUInt16LE(1, pos + 4);
  header.writeUInt16LE(32, pos + 6);
  header.writeUInt32LE(entry.length, pos + 8);
  header.writeUInt32LE(offset, pos + 12);
  offset += entry.length;
}
await writeFile(path.join(desktop, "icon.ico"), Buffer.concat([header, ...entries]));
if (process.platform === "darwin") {
  const { tmpdir } = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  const temp = await mkdtemp(path.join(tmpdir(), "neko-icons-"));
  try {
    const set = path.join(temp, "Neko.iconset");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(set);
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        await cat(size * scale)
          .png()
          .toFile(path.join(set, `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`));
      }
    }
    execFileSync("/usr/bin/iconutil", ["-c", "icns", set, "-o", path.join(desktop, "icon.icns")]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
