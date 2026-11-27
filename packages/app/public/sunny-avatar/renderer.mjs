import {
  createTouchResponse,
  touchResponseAt,
  blendTouchExpression,
  smoothTouchFeedback,
  followTouchFeedback,
  scaleTouchFeedback,
  shapeTouchProfile,
  touchAfterglow,
} from "./touch-response.mjs";
import { gestureFeedback, applyGestureSample, contactStrength } from "./gestures.mjs";
import {
  TEXTURE_SIZE,
  REGISTERED_TEXTURES,
  loadLocalTexture,
  createRegisteredSampler,
  createPatchField,
} from "./textures.mjs";
import {
  FRAME_MS,
  DEMO_EXPRESSIONS,
  gridFor,
  glyphForLight,
  shouldDrawGlyph,
  poseAt,
  samplePosition,
  shouldAnimate,
  STATES,
  createExpressionRig,
  createSampleField,
} from "./model.mjs";

/** Canvas contains glyph ink only. The image is read once into an offscreen sampler. */
function addCompletedTouchAfterglow(response, profile, touch, elapsed) {
  const afterglow = touchAfterglow(profile, touch, elapsed);
  for (const key of Object.keys(afterglow))
    response[key] = Math.min(1, (response[key] ?? 0) + afterglow[key]);
}

export async function mountAvatar(
  canvas,
  {
    imageUrl = new URL("./portrait.png", document.baseURI),
    onStatus = () => {},
    onActivityChange,
    onVisibilityChange,
    demoExpressions = false,
    textures = REGISTERED_TEXTURES,
  } = {},
) {
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Canvas 2D is unavailable.");
  const source = document.createElement("canvas");
  source.width = source.height = TEXTURE_SIZE;
  const sampler = source.getContext("2d", { willReadFrequently: true });
  if (!sampler) throw new Error("Portrait sampler is unavailable.");
  const image = new Image();
  image.src = String(imageUrl);
  try {
    await image.decode();
  } catch {
    throw new Error("The local portrait could not be loaded.");
  }
  sampler.drawImage(image, 0, 0, TEXTURE_SIZE, TEXTURE_SIZE);
  const pixels = sampler.getImageData(0, 0, TEXTURE_SIZE, TEXTURE_SIZE).data;
  const textureResults = await Promise.allSettled(
    textures.map(async (texture) => ({
      ...texture,
      pixels: await loadLocalTexture(texture.url ?? new URL(texture.file, imageUrl)),
    })),
  );
  const loadedTextures = textureResults
    .filter((result) => result.status === "fulfilled")
    .map((result) => result.value);
  const textureFailures = textureResults.filter((result) => result.status === "rejected");
  const patches = createRegisteredSampler(pixels, loadedTextures);
  const textureMode = { mouth: patches.hasMouth, eyes: patches.hasEyes };
  const color = [0, 0, 0];
  canvas.dataset.textures = loadedTextures.map((texture) => texture.kind).join(",");
  // Precompute a bounded 15-bit palette; avoid powers and CSS strings per cell/frame.
  const tone = (value) => Math.round(255 * (value / 255) ** 0.72);
  const palette = Array.from(
    { length: 32768 },
    (_, key) =>
      `rgb(${tone((((key >> 10) & 31) * 255) / 31)} ${tone((((key >> 5) & 31) * 255) / 31)} ${tone(((key & 31) * 255) / 31)})`,
  );

  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let rig = createExpressionRig();
  let touch = null;
  const nextTouchResponse = createTouchResponse();
  let touchProfile = null;
  let touchExpressionRelease = null;
  let completedContact = false;
  let contactSample = null;
  let lastMovementAt = -Infinity;
  let feedbackAt = 0;
  let smoothedFeedback = {};
  let smoothedExpression = {};
  let touchedAt = 0;
  let contactHeld = false;
  let releaseStrength = 1;
  let speaking = false,
    speechBlend = 0,
    poseTime = 0;
  const demo = DEMO_EXPRESSIONS;
  let demoIndex = 0,
    nextDemo = 2;
  let glyphStyle = "color";
  let density = 1.95,
    fieldKey = "",
    fields = [];
  const sampled = {};

  let state = "idle",
    active = true,
    intersecting = false,
    disposed = false,
    failed = false;
  let raf = 0,
    last = -Infinity,
    seconds = 0,
    previous = 0,
    frames = 0;
  let width = 1,
    height = 1;

  function resizeBackingStore(dpr) {
    const pixelWidth = Math.round(width * dpr),
      pixelHeight = Math.round(height * dpr);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  }

  function tactilePose(expression, pose) {
    const delta = seconds - feedbackAt;
    const elapsed = seconds - touchedAt;
    const contactElapsed =
      contactHeld && lastMovementAt >= touchedAt
        ? Math.min(elapsed, Math.max(0.2, seconds - lastMovementAt))
        : elapsed;
    const target = gestureFeedback(touch, contactElapsed, motion.matches, contactHeld);
    scaleTouchFeedback(target, touchProfile, contactHeld ? 1 : releaseStrength);
    if (contactHeld && !motion.matches) followTouchFeedback(target, contactSample, touch.region);
    const feedback = motion.matches ? target : smoothTouchFeedback(smoothedFeedback, target, delta);
    feedbackAt = seconds;
    const profile = shapeTouchProfile(touchProfile, touch, contactHeld ? elapsed : 0);
    const response =
      touchExpressionRelease && !contactHeld
        ? Object.fromEntries(
            Object.entries(touchExpressionRelease).map(([key, value]) => [
              key,
              value * Math.exp(-(seconds - touchedAt) / 0.24),
            ]),
          )
        : touchResponseAt(profile, contactElapsed, contactHeld, motion.matches);
    if (completedContact && !motion.matches)
      addCompletedTouchAfterglow(response, profile, touch, elapsed);
    const localResponse = motion.matches
      ? {}
      : smoothTouchFeedback(smoothedExpression, response, delta);
    const localExpression = blendTouchExpression(expression, localResponse);
    pose.sway += feedback.sway;
    // A bilateral protective reflex uses the real lid texture; manual eye actions retain priority.
    if (!(expression.blinkLeft || expression.blinkRight))
      pose.blink = Math.max(pose.blink, feedback.blink);
    canvas.dataset.contact = contactHeld ? touch.region : "";
    canvas.dataset.touchProfile = touchProfile?.name ?? "";
    canvas.dataset.touchExpression = JSON.stringify(localExpression);
    canvas.dataset.touchFeedback = JSON.stringify(feedback);
    return {
      expression: { ...localExpression, tilt: (expression.tilt || 0) + feedback.tilt },
      feedback,
    };
  }

  let displayedFrame = null;
  // Hit testing follows the texture coordinates of the frame the user can see.
  function sampleDisplayedPoint(x, y, field, out = {}) {
    if (!displayedFrame) return Object.assign(out, { x, y });
    const { pose, expression, feedback } = displayedFrame;
    const sample = samplePosition(x, y, pose, expression, field, out, textureMode);
    return applyGestureSample(sample, x, y, feedback);
  }
  function draw() {
    if (disposed || failed) return;
    const size = Math.min(width, height),
      ox = (width - size) / 2,
      oy = (height - size) / 2;
    const { columns, rows, dpr } = gridFor(size, size, density);
    const cw = size / columns,
      ch = size / rows;
    // DPR can change without a CSS ResizeObserver notification (zoom/monitor move).
    resizeBackingStore(dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#020605";
    ctx.fillRect(0, 0, width, height);
    // Tiny em-size ink was shorter than the row pitch: its repeated black gaps formed
    // a coarse grid on low-DPR panes. Overlap glyph ink, keeping the same @/RGB sampler.
    ctx.font = `bold ${ch * 2}px monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    if (demoExpressions && !motion.matches && seconds >= nextDemo) {
      const name = demo[demoIndex++ % demo.length];
      rig.setExpression(name, { duration: 5, strength: 0.9 }, seconds);
      nextDemo = seconds + 7.5;
    }
    const expression = motion.matches ? {} : rig.update(seconds);
    speechBlend +=
      ((speaking ? 1 : 0) - speechBlend) * (1 - Math.exp(-6 * Math.max(0, seconds - poseTime)));
    poseTime = seconds;
    const pose = poseAt(seconds, true, motion.matches);
    const { expression: tactileExpression, feedback } = tactilePose(expression, pose);
    pose.mouth *= speechBlend;
    if (Math.abs((expression.blinkLeft || 0) - (expression.blinkRight || 0)) > 0.001)
      pose.blink = 0;
    canvas.dataset.expression = JSON.stringify(expression);
    const patchFrame = patches.prepare(tactileExpression, pose);
    displayedFrame = { pose, expression: tactileExpression, feedback };

    // Spend the glyph budget on the contained portrait, never its black letterboxing.
    const key = `${columns}:${rows}:${width}:${height}`;
    if (fieldKey !== key) {
      fields = Array.from({ length: columns * rows }, (_, i) => {
        const x = ((i % columns) + 0.5) / columns,
          y = (Math.floor(i / columns) + 0.5) / rows;
        return {
          ...createSampleField(x, y),
          ...createPatchField(x, y),
        };
      });
      fieldKey = key;
    }
    for (let row = 0; row < rows; row++)
      for (let col = 0; col < columns; col++) {
        const dx = ox + (col + 0.5) * cw,
          dy = oy + (row + 0.5) * ch;
        const nx = (dx - ox) / size,
          ny = (dy - oy) / size;
        if (nx < 0 || nx > 1 || ny < 0 || ny > 1) continue;
        const field = fields[row * columns + col];
        const p = sampleDisplayedPoint(nx, ny, field, sampled);
        patches.sample(p.x, p.y, field, patchFrame, color);
        const r = Math.max(0, Math.min(255, Math.round(color[0]))),
          g = Math.max(0, Math.min(255, Math.round(color[1]))),
          b = Math.max(0, Math.min(255, Math.round(color[2])));
        const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        if (!shouldDrawGlyph(light)) continue;
        // Lift dark hair without clipping the portrait's facial highlights.
        ctx.fillStyle = palette[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)];
        ctx.fillText(glyphForLight(light, glyphStyle), dx, dy);
      }
    frames++;
    canvas.dataset.frames = String(frames);
    const grid = `${columns} × ${rows}`;
    if (canvas.dataset.grid !== grid) canvas.dataset.grid = grid;
  }
  function render() {
    try {
      draw();
    } catch {
      failed = true;
      if (wasVisible !== false) {
        wasVisible = false;
        onVisibilityChange?.(false);
      }
      cancelAnimationFrame(raf);
      if (wasEnabled !== false) {
        wasEnabled = false;
        onActivityChange?.(false);
      }
      onStatus("Canvas rendering failed. Reload to retry.");
    }
  }
  const enabled = () =>
    shouldAnimate({
      visible: !document.hidden,
      intersecting,
      active,
      reduced: motion.matches,
      ready: !disposed && !failed,
    });
  function tick(now) {
    raf = 0;
    if (!enabled()) {
      // Reconcile the still frame even if a media/visibility event was coalesced.
      sync();
      return;
    }
    if (now - last >= FRAME_MS) {
      seconds += previous ? Math.min(0.1, (now - previous) / 1000) : 0;
      previous = now;
      last = Number.isFinite(last) ? now - ((now - last) % FRAME_MS) : now;
      render();
    }
    if (enabled()) raf = requestAnimationFrame(tick);
  }
  let wasEnabled;
  let wasVisible;
  function resetContact() {
    touch = null;
    touchProfile = null;
    touchExpressionRelease = null;
    completedContact = false;
    contactSample = null;
    lastMovementAt = -Infinity;
    smoothedFeedback = {};
    smoothedExpression = {};
    feedbackAt = seconds;
    contactHeld = false;
  }
  function sync() {
    const visible = !document.hidden && intersecting && active && !failed && !disposed;
    if (!visible || motion.matches) resetContact();
    if (visible !== wasVisible) {
      wasVisible = visible;
      onVisibilityChange?.(visible);
    }
    const nextEnabled = enabled();
    if (nextEnabled !== wasEnabled) {
      wasEnabled = nextEnabled;
      onActivityChange?.(nextEnabled);
    }
    cancelAnimationFrame(raf);
    raf = 0;
    previous = 0;
    if (!document.hidden && intersecting && active && !failed && !disposed) render();
    if (enabled()) raf = requestAnimationFrame(tick);
  }
  const resize = new ResizeObserver(([entry]) => {
    width = Math.max(1, entry.contentRect.width);
    height = Math.max(1, entry.contentRect.height);
    const { dpr } = gridFor(width, height);
    resizeBackingStore(dpr);
    sync();
  });
  const intersection = new IntersectionObserver(([entry]) => {
    intersecting = entry.isIntersecting;
    sync();
  });
  let resolution = matchMedia(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`);
  function resolutionChanged() {
    resolution.removeEventListener("change", resolutionChanged);
    resolution = matchMedia(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`);
    resolution.addEventListener("change", resolutionChanged);
    // A visible reduced-motion portrait has no RAF to reconcile its backing store.
    sync();
  }
  resolution.addEventListener("change", resolutionChanged);
  resize.observe(canvas);
  intersection.observe(canvas);
  document.addEventListener("visibilitychange", sync);
  motion.addEventListener("change", sync);
  onStatus(
    textureFailures.length
      ? "Some expression textures could not load; unavailable regions use the neutral portrait."
      : "Ready · 20 fps target · local simulation",
  );
  return {
    mapPoint(point) {
      return sampleDisplayedPoint(point.x, point.y);
    },
    setState(next) {
      if (!STATES.includes(next)) throw new Error("Unknown avatar state");
      state = next;
      speaking = state === "speaking";
      sync();
    },
    clearExpression() {
      rig = createExpressionRig();
      sync();
    },
    setExpression(name, options) {
      if (disposed) return;
      demoExpressions = false;
      rig.setExpression(name, options, seconds);
      sync();
    },
    setContact(region) {
      if (disposed || failed || !wasVisible || motion.matches) return;
      if ((!region && !contactHeld) || (contactHeld && touch?.region === region)) return;
      if (region) {
        let kind = "cheek_poke";
        if (region === "head") kind = "head_pat";
        else if (region.endsWith("_shoulder")) kind = "shoulder_stroke";
        touch = { kind, region };
        touchProfile = nextTouchResponse(region);
        touchExpressionRelease = null;
        completedContact = false;
        contactSample = null;
        lastMovementAt = -Infinity;
        touchedAt = seconds;
        contactHeld = true;
        releaseStrength = 1;
      } else if (contactHeld) {
        const elapsed =
          lastMovementAt >= touchedAt
            ? Math.min(seconds - touchedAt, Math.max(0.2, seconds - lastMovementAt))
            : seconds - touchedAt;
        touchExpressionRelease = { ...smoothedExpression };
        releaseStrength = contactStrength(elapsed);
        touchedAt = seconds;
        contactHeld = false;
      }
      // Contact redraws immediately without restarting the ongoing frame clock/RAF.
      render();
    },
    updateContact(sample) {
      if (!contactHeld || disposed || failed || motion.matches) return;
      if (sample && sample.region === touch.region) {
        if (
          contactSample &&
          Math.hypot(sample.x - contactSample.x, sample.y - contactSample.y) > 0.0005
        )
          lastMovementAt = seconds;
        contactSample = sample;
        touch = {
          kind: sample.kind,
          region: sample.region,
          durationMs: sample.durationMs,
          count: sample.count,
        };
      }
    },
    reactToGesture(gesture, fromContact = false) {
      if (disposed || failed || !wasVisible || motion.matches) return;
      // A completed pointer gesture uses its existing contact profile and continuous release.
      if (
        fromContact &&
        touch?.region === gesture.region &&
        !contactHeld &&
        touchExpressionRelease
      ) {
        touch = gesture;
        completedContact = true;
        render();
        return;
      }
      touch = gesture;
      touchProfile = nextTouchResponse(gesture.region);
      touchExpressionRelease = null;
      completedContact = false;
      contactSample = null;
      lastMovementAt = -Infinity;
      touchedAt = seconds;
      contactHeld = false;
      releaseStrength = 1;
      sync();
    },
    stopDemo() {
      demoExpressions = false;
    },
    setSpeaking(value) {
      if (disposed) return;
      demoExpressions = false;
      speaking = Boolean(value);
      sync();
    },
    setDensity(next) {
      density = next === "retro" ? 1 : 1.95;
      glyphStyle = next === "retro" ? "retro" : "color";
      sync();
    },
    setActive(next) {
      active = Boolean(next);
      sync();
    },
    dispose() {
      disposed = true;
      if (wasVisible !== false) {
        wasVisible = false;
        onVisibilityChange?.(false);
      }
      if (wasEnabled !== false) {
        wasEnabled = false;
        onActivityChange?.(false);
      }
      cancelAnimationFrame(raf);
      resize.disconnect();
      intersection.disconnect();
      document.removeEventListener("visibilitychange", sync);
      motion.removeEventListener("change", sync);
      resolution.removeEventListener("change", resolutionChanged);
    },
  };
}
