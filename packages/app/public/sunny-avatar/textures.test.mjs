import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NEUTRAL_MOUTH,
  textureWeights,
  featherMask,
  interpolateMouth,
  mapMouth,
  cavityFactor,
  sampleTexture,
  createRegisteredSampler,
  TEXTURE_SIZE,
  mouthContour,
  REGISTERED_TEXTURES,
  createPatchField,
  NEUTRAL_EYES,
  lidSample,
} from "./textures.mjs";
const smile = {
  ...NEUTRAL_MOUTH,
  cx: 0.51,
  cy: 0.62,
  halfWidth: 0.065,
  top: 0.59,
  gapTop: 0.609,
  gapBottom: 0.635,
  bottom: 0.653,
};
test("texture weights are convex and unavailable variants stay neutral", () => {
  for (let strength = -1; strength < 3; strength += 0.1) {
    const weights = textureWeights(
      { smile: strength, surprise: strength },
      { mouth: strength, blink: strength },
    );
    assert.ok(Object.values(weights).every((v) => v >= 0 && v <= 1));
    assert.ok(Math.abs(weights.neutral + weights.smile + weights.speaking - 1) < 1e-12);
  }
  const unavailable = textureWeights({ smile: 1, surprise: 1 }, { mouth: 1, blink: 1 }, []);
  assert.equal(unavailable.neutral, 1);
  assert.ok(Object.entries(unavailable).every(([key, value]) => key === "neutral" || value === 0));
});
test("patches have exact zero outside support and smooth feather edges", () => {
  assert.equal(featherMask(0.503, 0.628, 0.503, 0.628, 0.1, 0.08), 1);
  assert.equal(featherMask(0.7, 0.628, 0.503, 0.628, 0.1, 0.08), 0);
  const edge = featherMask(0.603 - 1e-6, 0.628, 0.503, 0.628, 0.1, 0.08);
  assert.ok(edge < 1e-8);
});
test("every blended source lip contour maps onto the same intermediate lip", () => {
  for (let weight = 0; weight <= 1; weight += 0.05) {
    const target = interpolateMouth(NEUTRAL_MOUTH, [{ kind: "smile", mouth: smile }], {
      neutral: 1 - weight,
      smile: weight,
    });
    for (const source of weight === 0 ? [NEUTRAL_MOUTH] : [NEUTRAL_MOUTH, smile])
      for (const key of ["top", "gapTop", "gapBottom", "bottom"]) {
        const sample = mapMouth(target.cx, target[key], target, source);
        assert.ok(Math.abs(sample.y - source[key]) < 1e-10);
        assert.equal(sample.x, source.cx);
      }
  }
});
test("new cavity uses open texture instead of a ghost neutral lip seam", () => {
  assert.equal(cavityFactor(0.628, NEUTRAL_MOUTH), 0);
  assert.equal(cavityFactor(0.622, smile), 1);
  assert.equal(cavityFactor(smile.gapTop, smile), 0);
  assert.equal(cavityFactor(smile.gapBottom, smile), 0);
});
test("bilinear sample preserves source colors and safely clamps edges", () => {
  const pixels = new Uint8ClampedArray([
    0, 0, 0, 255, 100, 0, 0, 255, 0, 100, 0, 255, 100, 100, 0, 255,
  ]);
  assert.deepEqual(sampleTexture(pixels, 0.5, 0.5, [], 2), [50, 50, 0]);
  assert.deepEqual(sampleTexture(pixels, 5, -5, [], 2), [100, 0, 0]);
});
test("wink closes only the requested eye and expression texture weights stay bounded", () => {
  const weights = textureWeights(
    { blinkLeft: 1, blinkRight: 0, laugh: 1 },
    { blink: 0, mouth: 1 },
    ["blink", "laugh", "speaking"],
  );
  assert.equal(weights.blinkLeft, 1);
  assert.equal(weights.blinkRight, 0);
  assert.equal(weights.laugh, 1);
  assert.equal(weights.speaking, 0);
  assert.equal(weights.neutral, 0);
});

test("neutral outside patches is byte-preserved even during full expression", () => {
  const base = new Uint8ClampedArray(TEXTURE_SIZE * TEXTURE_SIZE * 4);
  const variant = new Uint8ClampedArray(base.length);
  for (let i = 0; i < base.length; i += 4) {
    base.set([30, 50, 70, 255], i);
    variant.set([220, 160, 120, 255], i);
  }
  const sampler = createRegisteredSampler(base, [{ kind: "smile", mouth: smile, pixels: variant }]);
  const frame = sampler.prepare({ smile: 0.9 }, { mouth: 0, blink: 0 });
  const masks = { mouthPatch: 0, facePatch: 0, leftEyePatch: 0, rightEyePatch: 0 };
  assert.deepEqual(sampler.sample(0.2, 0.2, masks, frame, []), [30, 50, 70]);
  const mouth = sampler.sample(smile.cx, 0.62, { ...masks, mouthPatch: 1 }, frame, []);
  assert.ok(mouth.every((v, i) => Math.abs(v - [220, 160, 120][i]) < 1e-8));
  const neutral = sampler.prepare({}, { mouth: 0, blink: 0 });
  assert.deepEqual(
    sampler.sample(0.511, 0.628, { ...masks, mouthPatch: 1 }, neutral, []),
    [30, 50, 70],
  );
});

test("curved lip contours stay registered away from the center", () => {
  const target = interpolateMouth(NEUTRAL_MOUTH, [{ kind: "smile", mouth: smile }], {
    neutral: 0.4,
    smile: 0.6,
  });
  for (const u of [-0.8, -0.4, 0, 0.4, 0.8])
    for (const key of ["top", "gapTop", "gapBottom", "bottom"]) {
      const x = target.cx + u * target.halfWidth,
        y = mouthContour(target, key, x);
      const mapped = mapMouth(x, y, target, smile);
      assert.ok(Math.abs(mapped.y - mouthContour(smile, key, mapped.x)) < 1e-9);
    }
});
test("all local registrations have ordered contours and bounded eye landmarks", () => {
  assert.equal(REGISTERED_TEXTURES.length, 8);
  for (const texture of REGISTERED_TEXTURES) {
    if (texture.mouth) {
      const m = texture.mouth;
      assert.ok(m.top <= m.gapTop && m.gapTop <= m.gapBottom && m.gapBottom <= m.bottom);
      assert.ok(m.cx > 0.45 && m.cx < 0.55 && m.halfWidth < 0.1);
    }
    for (const eye of texture.eyes || [])
      assert.ok(eye.cy > 0.4 && eye.cy < 0.49 && eye.halfHeight > 0 && eye.halfHeight < 0.04);
  }
});

test("full smile retains its source at wide corners, folds and chin; neutral and other expressions stay safe", () => {
  const base = new Uint8ClampedArray(TEXTURE_SIZE * TEXTURE_SIZE * 4),
    variant = new Uint8ClampedArray(base.length);
  for (let y = 0; y < TEXTURE_SIZE; y++)
    for (let x = 0; x < TEXTURE_SIZE; x++) {
      const i = (y * TEXTURE_SIZE + x) * 4;
      base.set([30, 50, 70, 255], i);
      variant.set([x % 256, y % 256, (x + y) % 256, 255], i);
    }
  const points = [
    [0.427, 0.591],
    [0.595, 0.591],
    [0.454, 0.575],
    [0.568, 0.575],
    [0.511, 0.7],
    [0.428, 0.446],
  ];
  const descriptor = REGISTERED_TEXTURES.find((t) => t.kind === "laugh");
  const sampler = createRegisteredSampler(base, [{ ...descriptor, pixels: variant }]);
  const frame = sampler.prepare({ laugh: 1 }, { mouth: 0, blink: 0 });
  for (const [x, y] of points) {
    const actual = sampler.sample(x, y, createPatchField(x, y), frame, []),
      source = sampleTexture(variant, x, y, []);
    assert.ok(actual.every((v, i) => Math.abs(v - source[i]) < 1e-8));
  }
  const neutral = sampler.prepare({}, { mouth: 0, blink: 0 });
  for (const [x, y] of [...points, [0.2, 0.2], [0.5, 0.9]])
    assert.deepEqual(sampler.sample(x, y, createPatchField(x, y), neutral, []), [30, 50, 70]);
  for (const kind of ["pout", "sad", "angry", "surprise"]) {
    const texture = REGISTERED_TEXTURES.find((t) => t.kind === kind);
    const other = createRegisteredSampler(base, [{ ...texture, pixels: variant }]);
    const pose = other.prepare({ [kind]: 1 }, { mouth: 0, blink: 0 });
    for (const [x, y] of points)
      assert.ok(
        other
          .sample(x, y, createPatchField(x, y), pose, [])
          .every((v) => Number.isFinite(v) && v >= 0 && v <= 255),
      );
    assert.deepEqual(other.sample(0.2, 0.2, createPatchField(0.2, 0.2), pose, []), [30, 50, 70]);
  }
});

test("lid sweep covers the iris without scaling base eye geometry or touching brows/opposite eye", () => {
  const base = new Uint8ClampedArray(TEXTURE_SIZE * TEXTURE_SIZE * 4),
    closed = new Uint8ClampedArray(base.length);
  for (let i = 0; i < base.length; i += 4) {
    const n = i / 4;
    base.set([n % 256, Math.floor(n / TEXTURE_SIZE) % 256, 70, 255], i);
    closed.set([200, 120, 90, 255], i);
  }
  const lids = REGISTERED_TEXTURES.find((t) => t.kind === "blink");
  const sampler = createRegisteredSampler(base, [{ ...lids, pixels: closed }]);
  const neutral = sampler.prepare({}, { blink: 0, mouth: 0 });
  for (const alpha of [0, 0.25, 0.5, 0.75, 1]) {
    const frame = sampler.prepare({ blinkLeft: alpha }, { blink: 0, mouth: 0 });
    assert.deepEqual(frame.eyes, NEUTRAL_EYES);
    for (const [x, y] of [
      [0.602, 0.447],
      [0.602, 0.46],
      [0.428, 0.401],
      [0.48, 0.405],
      [0.511, 0.628],
    ]) {
      const field = createPatchField(x, y);
      assert.deepEqual(
        sampler.sample(x, y, field, frame, []),
        sampler.sample(x, y, field, neutral, []),
      );
    }
    const brow = lidSample(0.428, 0.401, NEUTRAL_EYES[0], lids.eyes[0], alpha);
    assert.equal(brow.coverage, 0);
  }
  const middle = lidSample(0.428, 0.452, NEUTRAL_EYES[0], lids.eyes[0], 0.5);
  assert.equal(middle.coverage, 0); // lower iris stays unchanged until the lid reaches it
  const full = lidSample(0.428, 0.447, NEUTRAL_EYES[0], lids.eyes[0], 1);
  assert.equal(full.coverage, 1);
  assert.equal(full.x, 0.428);
  assert.equal(full.y, 0.447);
});
