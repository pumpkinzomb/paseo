export const TEXTURE_SIZE = 1254;
// Normalized landmarks calibrated against the preserved generated originals.
const eyes = (cy = 0.447, halfHeight = 0.016) => [
  { cx: 0.428, cy, halfWidth: 0.043, halfHeight },
  { cx: 0.602, cy, halfWidth: 0.043, halfHeight },
];
export const REGISTERED_TEXTURES = [
  { kind: "blink", file: "portrait-eyelids-v1.png", eyes: eyes(0.462, 0.002) },
  {
    kind: "smile",
    file: "portrait-smile-v2.png",
    mouth: {
      cx: 0.512,
      cy: 0.623,
      halfWidth: 0.075,
      top: 0.593,
      gapTop: 0.606,
      gapBottom: 0.628,
      bottom: 0.657,
      cornerY: 0.596,
    },
    eyes: eyes(0.445, 0.013),
  },
  {
    kind: "laugh",
    file: "portrait-laugh-v1.png",
    mouth: {
      cx: 0.511,
      cy: 0.624,
      halfWidth: 0.084,
      top: 0.588,
      gapTop: 0.602,
      gapBottom: 0.629,
      bottom: 0.658,
      cornerY: 0.591,
    },
    eyes: eyes(0.446, 0.007),
  },
  {
    kind: "speaking",
    file: "portrait-speaking-v1.png",
    mouth: {
      cx: 0.512,
      cy: 0.633,
      halfWidth: 0.053,
      top: 0.604,
      gapTop: 0.62,
      gapBottom: 0.637,
      bottom: 0.665,
      cornerY: 0.632,
    },
  },
  {
    kind: "surprise",
    file: "portrait-surprise-v1.png",
    mouth: {
      cx: 0.511,
      cy: 0.633,
      halfWidth: 0.05,
      top: 0.602,
      gapTop: 0.62,
      gapBottom: 0.64,
      bottom: 0.669,
      cornerY: 0.633,
    },
    eyes: eyes(0.438, 0.022),
  },
  {
    kind: "pout",
    file: "portrait-pout-v1.png",
    mouth: {
      cx: 0.511,
      cy: 0.63,
      halfWidth: 0.038,
      top: 0.604,
      gapTop: 0.628,
      gapBottom: 0.628,
      bottom: 0.658,
      cornerY: 0.628,
    },
    eyes: eyes(0.447, 0.012),
  },
  {
    kind: "sad",
    file: "portrait-sad-v1.png",
    mouth: {
      cx: 0.511,
      cy: 0.628,
      halfWidth: 0.052,
      top: 0.604,
      gapTop: 0.627,
      gapBottom: 0.627,
      bottom: 0.653,
      cornerY: 0.632,
    },
    eyes: eyes(0.447, 0.015),
  },
  {
    kind: "angry",
    file: "portrait-angry-v1.png",
    mouth: {
      cx: 0.511,
      cy: 0.626,
      halfWidth: 0.053,
      top: 0.604,
      gapTop: 0.626,
      gapBottom: 0.626,
      bottom: 0.653,
      cornerY: 0.629,
    },
    eyes: eyes(0.447, 0.011),
  },
];
export const NEUTRAL_MOUTH = Object.freeze({
  cx: 0.511,
  cy: 0.628,
  halfWidth: 0.052,
  top: 0.604,
  gapTop: 0.628,
  gapBottom: 0.628,
  bottom: 0.658,
  cornerY: 0.628,
});
export const NEUTRAL_EYES = Object.freeze([
  { cx: 0.428, cy: 0.447, halfWidth: 0.043, halfHeight: 0.016 },
  { cx: 0.602, cy: 0.447, halfWidth: 0.043, halfHeight: 0.016 },
]);
const clamp = (value) => Math.max(0, Math.min(1, value));
const smooth = (value) => {
  value = clamp(value);
  return value * value * (3 - 2 * value);
};
export function featherMask(x, y, cx, cy, rx, ry) {
  const radius = Math.hypot((x - cx) / rx, (y - cy) / ry);
  return 1 - smooth((radius - 0.68) / 0.32);
}
function interiorMask(x, y, cx, cy, rx, ry) {
  return 1 - smooth((Math.hypot((x - cx) / rx, (y - cy) / ry) - 0.82) / 0.18);
}
export function createPatchField(x, y) {
  return {
    // One connected cheek/nasolabial/chin support; feather only at the face interior edge.
    facePatch: interiorMask(x, y, 0.511, 0.59, 0.183, 0.165),
    mouthPatch: interiorMask(x, y, 0.511, 0.625, 0.12, 0.1),
    leftEyePatch: featherMask(x, y, 0.428, 0.447, 0.065, 0.053),
    rightEyePatch: featherMask(x, y, 0.602, 0.447, 0.065, 0.053),
  };
}
export function textureWeights(expression, pose, available = ["smile", "speaking", "blink"]) {
  const requested = {
    smile: Math.max(0, expression.smile || 0) / 0.9,
    laugh: expression.laugh || 0,
    pout: (expression.pout || 0) / 0.8,
    surprise: (expression.surprise || 0) / 0.7,
    sad: Math.max(expression.sad || 0, (expression.worry || 0) * 0.4),
    angry: expression.angry || 0,
  };
  const weights = {};
  let total = 0;
  for (const [kind, value] of Object.entries(requested)) {
    weights[kind] = available.includes(kind) ? clamp(value) : 0;
    total += weights[kind];
  }
  const scale = Math.max(1, total);
  for (const kind of Object.keys(requested)) weights[kind] /= scale;
  total = Math.min(1, total);
  weights.speaking = available.includes("speaking") ? clamp(pose.mouth || 0) * (1 - total) : 0;
  weights.neutral = 1 - total - weights.speaking;
  weights.blink = available.includes("blink") ? clamp(pose.blink || 0) : 0;
  weights.blinkLeft = available.includes("blink")
    ? clamp(Math.max(weights.blink, expression.blinkLeft || 0))
    : 0;
  weights.blinkRight = available.includes("blink")
    ? clamp(Math.max(weights.blink, expression.blinkRight || 0))
    : 0;
  return weights;
}
export function interpolateMouth(neutral, textures, weights) {
  const shape = { ...neutral };
  for (const key of Object.keys(shape)) {
    shape[key] = neutral[key] * weights.neutral;
    for (const texture of textures) shape[key] += texture.mouth[key] * (weights[texture.kind] || 0);
  }
  return shape;
}
function mapInterval(value, fromA, fromB, toA, toB) {
  return fromB - fromA < 1e-8
    ? (toA + toB) / 2
    : toA + ((toB - toA) * (value - fromA)) / (fromB - fromA);
}
/** Align upper lip, cavity boundaries and lower lip, not just the mouth's bounding box. */
export function mouthContour(shape, key, x) {
  const u = Math.min(0.999, Math.abs((x - shape.cx) / shape.halfWidth));
  return shape[key] + ((shape.cornerY ?? shape.cy) - shape[key]) * u * u;
}
export function mapMouth(x, y, from, to, out = {}) {
  out.x = to.cx + ((x - from.cx) * to.halfWidth) / from.halfWidth;
  const fTop = mouthContour(from, "top", x),
    fGapTop = mouthContour(from, "gapTop", x),
    fGapBottom = mouthContour(from, "gapBottom", x),
    fBottom = mouthContour(from, "bottom", x);
  const tTop = mouthContour(to, "top", out.x),
    tGapTop = mouthContour(to, "gapTop", out.x),
    tGapBottom = mouthContour(to, "gapBottom", out.x),
    tBottom = mouthContour(to, "bottom", out.x);
  let a0 = from.cy - 0.08,
    a1 = fTop,
    b0 = to.cy - 0.08,
    b1 = tTop;
  if (y > fBottom) {
    a0 = fBottom;
    a1 = from.cy + 0.08;
    b0 = tBottom;
    b1 = to.cy + 0.08;
  } else if (y > fGapBottom) {
    a0 = fGapBottom;
    a1 = fBottom;
    b0 = tGapBottom;
    b1 = tBottom;
  } else if (y > fGapTop) {
    a0 = fGapTop;
    a1 = fGapBottom;
    b0 = tGapTop;
    b1 = tGapBottom;
  } else if (y > fTop) {
    a0 = fTop;
    a1 = fGapTop;
    b0 = tTop;
    b1 = tGapTop;
  }
  out.y = mapInterval(y, a0, a1, b0, b1);
  return out;
}
/** Neutral has no cavity texture. Renormalize available open sources inside the new opening. */
export function cavityFactor(y, shape, x = shape.cx) {
  const top = mouthContour(shape, "gapTop", x),
    bottom = mouthContour(shape, "gapBottom", x);
  if (bottom - top < 0.0002) return 0;
  const feather = Math.min(0.002, (bottom - top) / 3);
  return smooth((y - top) / feather) * smooth((bottom - y) / feather);
}
export function mapEye(x, y, from, to, out = {}) {
  out.x = to.cx + ((x - from.cx) * to.halfWidth) / from.halfWidth;
  out.y =
    to.cy + ((y - from.cy) * Math.max(0.001, to.halfHeight)) / Math.max(0.001, from.halfHeight);
  out.y = y + (out.y - y) * Math.exp(-(((y - from.cy) / 0.033) ** 4));
  return out;
}
/** Move a textured upper lid over an unchanged iris; never scale an eye or eyebrow. */
export function lidSample(x, y, openEye, closedEye, alpha, out = {}) {
  alpha = clamp(alpha);
  const u = (x - openEye.cx) / openEye.halfWidth,
    corner = Math.min(1, u * u);
  const upper = openEye.cy - openEye.halfHeight * Math.sqrt(1 - corner) - 0.003;
  const lash = closedEye.cy - 0.007 * corner;
  const front = upper + (lash - upper) * smooth(alpha);
  const horizontal = 1 - smooth((Math.abs(u) - 0.9) / 0.3);
  const vertical =
    smooth((y - (upper - 0.009)) / 0.006) * (1 - smooth((y - (lash + 0.01)) / 0.006));
  const sweep = 1 - smooth((y - front + 0.0015) / 0.003);
  const finish = smooth((alpha - 0.85) / 0.15);
  out.coverage =
    alpha === 0 ? 0 : horizontal * vertical * (sweep + (1 - sweep) * finish) * smooth(alpha / 0.1);
  out.x = x;
  out.y = y + (lash - front);
  return out;
}
export async function loadLocalTexture(url, size = TEXTURE_SIZE) {
  const resolved = new URL(url, location.href);
  if (resolved.origin !== location.origin) throw new Error("Expression textures must be local.");
  const image = new Image();
  image.src = resolved.href;
  try {
    await image.decode();
  } catch {
    throw new Error(`Expression texture could not load: ${resolved.pathname.split("/").pop()}`);
  }
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const sampler = canvas.getContext("2d", { willReadFrequently: true });
  if (!sampler) throw new Error("Expression texture sampler unavailable.");
  sampler.drawImage(image, 0, 0, size, size);
  return sampler.getImageData(0, 0, size, size).data;
}

/** Bilinear sampling avoids pixel-step lip motion; caller reuses the output buffer. */
export function sampleTexture(pixels, x, y, out, size = TEXTURE_SIZE) {
  const sx = clamp(x) * (size - 1),
    sy = clamp(y) * (size - 1);
  const ix = Math.floor(sx),
    iy = Math.floor(sy),
    fx = sx - ix,
    fy = sy - iy;
  const a = (iy * size + ix) * 4,
    b = (iy * size + Math.min(size - 1, ix + 1)) * 4;
  const c = (Math.min(size - 1, iy + 1) * size + ix) * 4,
    d = (Math.min(size - 1, iy + 1) * size + Math.min(size - 1, ix + 1)) * 4;
  for (let channel = 0; channel < 3; channel++)
    out[channel] =
      (pixels[a + channel] * (1 - fx) + pixels[b + channel] * fx) * (1 - fy) +
      (pixels[c + channel] * (1 - fx) + pixels[d + channel] * fx) * fy;
  return out;
}

/** A frame-wide recipe is computed once; per-glyph samplers reuse their work buffers. */
export function createRegisteredSampler(neutralPixels, textures) {
  const mouths = textures.filter((texture) => texture.mouth),
    eyelids = textures.find((texture) => texture.kind === "blink");
  const available = textures.map((texture) => texture.kind);
  const mapped = {},
    sampled = [0, 0, 0],
    accumulated = [0, 0, 0],
    lid = {};
  function prepare(expression, pose) {
    const weights = textureWeights(expression, pose, available);
    const baseEyes = NEUTRAL_EYES.map((eye, index) => {
      const result = { ...eye };
      for (const key of Object.keys(result)) {
        result[key] = eye[key];
        for (const texture of mouths)
          if (texture.eyes)
            result[key] += (texture.eyes[index][key] - eye[key]) * (weights[texture.kind] || 0);
      }
      return result;
    });
    return {
      weights,
      mouth: interpolateMouth(NEUTRAL_MOUTH, mouths, weights),
      eyes: baseEyes,
    };
  }

  function sampleMouth(x, y, field, frame, out) {
    const weights = frame.weights;
    if (field.mouthPatch > 0 && weights.neutral < 0.9999) {
      const cavity = cavityFactor(y, frame.mouth, x);
      const neutralWeight = weights.neutral * (1 - cavity);
      mapMouth(x, y, frame.mouth, NEUTRAL_MOUTH, mapped);
      sampleTexture(neutralPixels, mapped.x, mapped.y, sampled);
      for (let c = 0; c < 3; c++) accumulated[c] = sampled[c] * neutralWeight;
      let total = neutralWeight;
      for (const texture of mouths) {
        const weight = weights[texture.kind] || 0;
        if (weight < 0.00001) continue;
        mapMouth(x, y, frame.mouth, texture.mouth, mapped);
        sampleTexture(texture.pixels, mapped.x, mapped.y, sampled);
        for (let c = 0; c < 3; c++) accumulated[c] += sampled[c] * weight;
        total += weight;
      }
      if (total > 0)
        for (let c = 0; c < 3; c++) out[c] += (accumulated[c] / total - out[c]) * field.mouthPatch;
    }
  }
  function sampleFaceInterior(x, y, field, frame, out) {
    const weights = frame.weights;
    if (field.facePatch > 0) {
      let weight = 0;
      for (let c = 0; c < 3; c++) accumulated[c] = 0;
      for (const texture of mouths) {
        const w = weights[texture.kind] || 0;
        if (w < 0.001) continue;
        sampleTexture(texture.pixels, x, y, sampled);
        for (let c = 0; c < 3; c++) accumulated[c] += sampled[c] * w;
        weight += w;
      }
      if (weight > 0)
        for (let c = 0; c < 3; c++)
          out[c] += (accumulated[c] / weight - out[c]) * field.facePatch * weight;
    }
  }
  function sampleEye(x, y, field, frame, out, eye) {
    const weights = frame.weights;
    const alpha = weights[eye === 0 ? "blinkLeft" : "blinkRight"] ?? weights.blink;
    const mask = field[eye === 0 ? "leftEyePatch" : "rightEyePatch"];
    if (mask <= 0) return;
    let emotionWeight = 0;
    for (let c = 0; c < 3; c++) accumulated[c] = 0;
    for (const texture of mouths) {
      const w = texture.eyes ? weights[texture.kind] || 0 : 0;
      if (w < 0.001) continue;
      mapEye(x, y, frame.eyes[eye], texture.eyes[eye], mapped);
      sampleTexture(texture.pixels, mapped.x, mapped.y, sampled);
      for (let c = 0; c < 3; c++) accumulated[c] += sampled[c] * w;
      emotionWeight += w;
    }
    lid.coverage = 0;
    if (eyelids && alpha > 0.001) lidSample(x, y, frame.eyes[eye], eyelids.eyes[eye], alpha, lid);
    if (emotionWeight < 0.001 && lid.coverage < 0.001) return;
    mapEye(x, y, frame.eyes[eye], NEUTRAL_EYES[eye], mapped);
    sampleTexture(neutralPixels, mapped.x, mapped.y, sampled);
    for (let c = 0; c < 3; c++) accumulated[c] += sampled[c] * (1 - emotionWeight);
    if (eyelids && lid.coverage > 0) {
      sampleTexture(eyelids.pixels, lid.x, lid.y, sampled);
      for (let c = 0; c < 3; c++) accumulated[c] += (sampled[c] - accumulated[c]) * lid.coverage;
    }
    for (let c = 0; c < 3; c++) out[c] += (accumulated[c] - out[c]) * mask;
  }
  function sample(x, y, field, frame, out) {
    const index =
      (Math.round(clamp(y) * (TEXTURE_SIZE - 1)) * TEXTURE_SIZE +
        Math.round(clamp(x) * (TEXTURE_SIZE - 1))) *
      4;
    out[0] = neutralPixels[index];
    out[1] = neutralPixels[index + 1];
    out[2] = neutralPixels[index + 2];
    sampleFaceInterior(x, y, field, frame, out);
    // Registered lips and eyes overwrite the connected interior; never raw-fade two contours.
    sampleMouth(x, y, field, frame, out);
    sampleEye(x, y, field, frame, out, 0);
    sampleEye(x, y, field, frame, out, 1);
    return out;
  }
  return { prepare, sample, hasMouth: mouths.length > 0, hasEyes: Boolean(eyelids) };
}
