// Exercise Metro's production dependency initialization, which differs from Vitest/Vite.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
const dist = path.resolve(process.argv[2] ?? "packages/app/dist");
const web = "_expo/static/js/web";
const chunks = readdirSync(path.join(dist, web)).filter((name) =>
  /^memory-network-.*\.js$/.test(name),
);
assert.equal(chunks.length, 1, "Expected the exported memory-network chunk");
const chunk = web + "/" + chunks[0];
const source = readFileSync(path.join(dist, chunk), "utf8");
const entry = source
  .split("\n")
  .find((line) => line.includes(".mountNetwork="))
  ?.match(/},(\d+),\[/);
assert.ok(entry, "Memory network entry module missing");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = path.resolve(dist, "." + (url.pathname === "/" ? "/index.html" : url.pathname));
    if (
      url.origin !== "http://localhost:3001" ||
      !file.startsWith(dist + path.sep) ||
      !file.match(/\.(js|html|css|woff2?|ttf)$/)
    )
      return route.abort();
    return route.fulfill({ path: file });
  });
  await page.goto("http://localhost:3001/");
  await page.addScriptTag({ url: "/" + chunk });
  const result = await page.evaluate(async (id) => {
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;z-index:999999;background:#222";
    document.body.append(host);
    const nodes = Array.from({ length: 20 }, (_, i) => ({
      note: { key: "Memory " + i },
      missing: [],
      degree: 4,
    }));
    const links = Array.from({ length: 53 }, (_, i) => ({
      source: nodes[i % 20],
      target: nodes[(i + 1 + Math.floor(i / 20)) % 20],
      explicit: false,
    }));
    const graph = globalThis
      .__r(id)
      .mountNetwork(
        host,
        { nodes, links },
        { fg: "#ffffff", accent: "#22ffaa", muted: "#999999", bg: "#222222", warning: "#ffff00" },
        () => {},
      );
    try {
      await Promise.race([
        graph.settled,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Graph never settled")), 8000),
        ),
      ]);
      await new Promise(requestAnimationFrame);
      const canvas = host.querySelector("canvas");
      const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
      const before = graph.scale();
      graph.zoom(1.2);
      return { painted: pixels.some((v, i) => i % 4 === 3 && v > 0), zoom: graph.scale() > before };
    } finally {
      graph.destroy();
    }
  }, Number(entry[1]));
  assert.deepEqual(result, { painted: true, zoom: true });
  console.log("PASS exported memory graph rendered and zoomed with 20 nodes and 53 links");
} finally {
  await browser.close();
}
