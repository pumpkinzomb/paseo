// Run this exported function with Paseo browser_evaluate in the owned preview tab.
export default async function checkSunnyPreview() {
  const results = [];
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const canvas = document.querySelector("canvas");
  const frame = () => Number(canvas.dataset.frames);
  const check = (name, ok) => {
    results.push({ name, ok });
    if (!ok) throw new Error(name);
  };
  async function checkTactileProbe() {
    const { mountAvatar: mountProbe } = await import(new URL("./renderer.mjs", location.href));
    const probe = document.createElement("canvas");
    probe.style.cssText = "position:fixed;left:0;top:0;width:357px;height:675px";
    window.sunnyAvatar.setActive(false);
    document.body.append(probe);
    let tactile;
    try {
      tactile = await mountProbe(probe);
      await wait(200);
      tactile.setContact("head");
      tactile.setContact(null);
      tactile.reactToGesture({ kind: "head_pat", region: "head", count: 1, durationMs: 20 }, true);
      await wait(220);
      const completed = JSON.parse(probe.dataset.touchExpression);
      check(
        "short completed tap has expression after release",
        Math.max(completed.smile, completed.brow, completed.squint) > 0.02,
      );
      await wait(1500);
      check(
        "tap afterglow returns to neutral",
        Math.max(...Object.values(JSON.parse(probe.dataset.touchExpression)).map(Math.abs)) < 0.01,
      );
      tactile.setContact("head");
      tactile.setContact(null);
      await wait(220);
      check(
        "cancelled contact has no afterglow",
        Math.max(...Object.values(JSON.parse(probe.dataset.touchExpression)).map(Math.abs)) < 0.01,
      );
      tactile.setContact("left_cheek");
      tactile.updateContact({
        kind: "cheek_stroke",
        region: "left_cheek",
        x: 0.39,
        y: 0.57,
        count: 4,
        distance: 0.2,
        durationMs: 1200,
      });
      await wait(300);
      check(
        "long cheek stroke has a gentle expression",
        JSON.parse(probe.dataset.touchExpression).smile > 0.02,
      );
      tactile.setActive(false);
      tactile.setActive(true);
      await wait(100);
      check(
        "hide and restore clears follow-through",
        probe.dataset.contact === "" && probe.dataset.touchProfile === "",
      );
    } finally {
      tactile?.dispose();
      probe.remove();
      window.sunnyAvatar.setActive(true);
    }
  }

  const debug = new URLSearchParams(location.search).get("debug") === "1";
  if (!debug) {
    check("default has no controls", document.querySelectorAll("button,select,input").length === 0);
    check(
      "default has no labels or chrome",
      document.querySelector("#status").hidden &&
        !document.querySelector("#mode,#grid,header,footer,.notes"),
    );
    const context = canvas.getContext("2d"),
      fillText = context.fillText,
      glyphs = new Set();
    try {
      context.fillText = function (glyph, x, y) {
        glyphs.add(glyph);
        return fillText.call(this, glyph, x, y);
      };
      window.sunnyAvatar.setSpeaking(false);
    } finally {
      context.fillText = fillText;
    }
    check("default glyphs use color-only luminance", glyphs.size === 1 && glyphs.has("@"));
    const bounds = canvas.getBoundingClientRect();
    check(
      "canvas fills viewport",
      Math.abs(bounds.width - innerWidth) < 2 && Math.abs(bounds.height - innerHeight) < 2,
    );
    const initial = frame();
    await wait(1100);
    check("default avatar animates", frame() > initial);
    const winkSamples = [];
    const winkObserver = new MutationObserver(() =>
      winkSamples.push(JSON.parse(canvas.dataset.expression)),
    );
    winkObserver.observe(canvas, { attributes: true, attributeFilter: ["data-expression"] });
    window.sunnyAvatar.setExpression("wink", { duration: 30 });
    await wait(550);
    winkObserver.disconnect();
    check(
      "wink renders intermediate and closed frames",
      winkSamples.some((p) => p.blinkLeft > 0.1 && p.blinkLeft < 0.9) &&
        winkSamples.some((p) => p.blinkLeft > 0.98),
    );
    check(
      "wink returns open without a held pose",
      JSON.parse(canvas.dataset.expression).blinkLeft === 0,
    );
    check(
      "wink keeps opposite eye mouth and tilt steady",
      winkSamples.every((p) => p.blinkRight === 0 && p.smile === 0 && p.tilt === 0),
    );
    window.sunnyAvatar.setExpression("wink");
    await wait(70);
    const cancelFrom = JSON.parse(canvas.dataset.expression).blinkLeft;
    window.sunnyAvatar.setExpression("neutral");
    check(
      "wink cancellation starts at current closure",
      Math.abs(JSON.parse(canvas.dataset.expression).blinkLeft - cancelFrom) < 0.00001,
    );
    await wait(200);
    check(
      "cancelled wink reopens promptly",
      JSON.parse(canvas.dataset.expression).blinkLeft < 0.001,
    );
    check(
      "page-local expression controller",
      typeof window.sunnyAvatar?.setExpression === "function" &&
        typeof window.sunnyAvatar?.setSpeaking === "function",
    );
    window.sunnyAvatar.setExpression("smile", { duration: 4 });
    await wait(600);
    const pose = JSON.parse(canvas.dataset.expression);
    check("expression eases in", pose.smile > 0 && pose.smile < 0.65);
    window.sunnyAvatar.setExpression("pout", { duration: 4 });
    check(
      "interruption has no pose pop",
      Math.abs(JSON.parse(canvas.dataset.expression).smile - pose.smile) < 0.00001,
    );
    window.sunnyAvatar.setExpression("neutral");
    window.sunnyAvatar.setSpeaking(false);
    await checkTactileProbe();
    return { results, url: location.href, grid: canvas.dataset.grid };
  }
  check(
    "debug controls explicitly enabled",
    document.querySelectorAll("[data-state]").length === 4,
  );
  check(
    "debug expression controls labeled",
    document.querySelectorAll("button[data-expression]").length >= 12 &&
      document.querySelector("#expression-status").textContent.includes("simulated"),
  );
  const before = frame();
  await wait(1100);
  const fps = (frame() - before) / 1.1;
  check("15–24 fps", fps >= 15 && fps <= 24);
  document.querySelector("#toggle").click();
  const collapsed = frame();
  await wait(200);
  check("collapse stops frames", frame() === collapsed);
  document.querySelector("#toggle").click();
  await wait(200);
  check("expand resumes", frame() > collapsed);
  canvas.style.transform = "translateY(3000px)";
  await wait(200);
  const offscreen = frame();
  await wait(200);
  check("offscreen stops frames", frame() === offscreen);
  canvas.style.transform = "";
  await wait(200);
  check("onscreen resumes", frame() > offscreen);
  const { mountAvatar } = await import(new URL("./renderer.mjs", location.href));
  const { loadLocalTexture } = await import(new URL("./textures.mjs", location.href));
  let assetError = "";
  try {
    await loadLocalTexture(new URL("/missing-expression.png", location.href));
  } catch (error) {
    assetError = error.message;
  }
  check("local expression load failure explicit", assetError.includes("could not load"));
  let fallbackStatus = "";
  const fallback = document.createElement("canvas");
  fallback.style.cssText = "position:fixed;top:0;left:0;width:120px;height:120px";
  document.body.append(fallback);
  const fallbackAvatar = await mountAvatar(fallback, {
    textures: [{ kind: "smile", file: "missing-expression.png" }],
    onStatus: (message) => {
      fallbackStatus = message;
    },
  });
  await wait(150);
  check(
    "failed expression asset retains animated neutral",
    fallbackStatus.includes("neutral portrait") &&
      !fallback.dataset.textures &&
      Number(fallback.dataset.frames) > 0,
  );
  fallbackAvatar.dispose();
  fallback.remove();
  const resources = performance
    .getEntriesByType("resource")
    .filter((entry) => entry.name.includes("portrait-")).length;
  window.sunnyAvatar.setExpression("laugh", { duration: 5 });
  await wait(200);
  check(
    "expressions do not fetch per frame",
    performance.getEntriesByType("resource").filter((entry) => entry.name.includes("portrait-"))
      .length === resources,
  );
  let error = "";
  try {
    await mountAvatar({ getContext: () => null });
  } catch (e) {
    error = e.message;
  }
  check("canvas failure visible", error.includes("unavailable"));
  try {
    await mountAvatar(document.createElement("canvas"), { imageUrl: "/missing.png" });
    error = "";
  } catch (e) {
    error = e.message;
  }
  check("image failure visible", error.includes("portrait"));
  const probe = document.createElement("canvas");
  probe.style.cssText = "position:fixed;top:0;left:0;width:150px;height:150px";
  document.body.append(probe);
  const originalMatch = window.matchMedia;
  let avatar;
  try {
    window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
    avatar = await mountAvatar(probe, { textures: [] });
    avatar.setExpression("amused");
    avatar.setSpeaking(true);
    await wait(200);
    check("reduced motion ignores expression and speech", probe.dataset.expression === "{}");
    const still = probe.dataset.frames;
    await wait(200);
    check("reduced motion stops continuous frames", probe.dataset.frames === still);
  } finally {
    avatar?.dispose();
    window.matchMedia = originalMatch;
    probe.remove();
  }
  const second = document.createElement("canvas");
  second.style.cssText = "position:fixed;top:0;left:0;width:150px;height:150px";
  document.body.append(second);
  const mounted = await mountAvatar(second, { demoExpressions: true, textures: [] });
  mounted.setExpression("pout", { strength: 1, duration: 10 });
  await wait(2300);
  const manualPose = JSON.parse(second.dataset.expression);
  check(
    "manual expression takes precedence over demo",
    manualPose.pout > 0.7 && Math.abs(manualPose.smile) < 0.0001,
  );
  check("stopDemo API exists", typeof mounted.stopDemo === "function");
  mounted.dispose();
  const disposed = second.dataset.frames;
  await wait(200);
  check("dispose stops frames", second.dataset.frames === disposed);
  second.remove();
  document.querySelector("[data-state=speaking]").click();
  check(
    "speech simulation labeled",
    document.querySelector("#description").textContent.includes("estimated"),
  );
  document.querySelector("[data-state=idle]").click();
  return { results, fps, url: location.href, grid: canvas.dataset.grid };
}
