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
const mask = await sharp(pixels, { raw: { width: 128, height: 128, channels: 4 } }).trim().png().toBuffer();
await write(sharp(mask).resize(96, 96, {
  fit: "contain", background: "transparent",
}), "notification-icon.png");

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

