export const STATES = ["idle", "listening", "thinking", "speaking"];
export const FRAME_MS = 1000 / 20;
const RETRO_GLYPHS = ".:;irsx*oa#MW@";
// RGB owns luminance in the default portrait. Coverage must not encode it a second time.
export function glyphForLight(light, style = "color") {
  return style === "retro"
    ? RETRO_GLYPHS[
        Math.max(
          0,
          Math.min(RETRO_GLYPHS.length - 1, Math.floor((light / 256) * RETRO_GLYPHS.length)),
        )
      ]
    : "@";
}
// Measured matte stays below 8; hair highlights remain above this floor.
export const shouldDrawGlyph = (light) => light > 8;
export function gridFor(width, height, density = 1.95) {
  const rawColumns = Math.max(48, Math.round((width / 3.1) * density));
  const rawRows = Math.max(48, Math.round((height / 4.6) * density));
  const scale = Math.min(
    1,
    240 / rawColumns,
    240 / rawRows,
    Math.sqrt(40000 / (rawColumns * rawRows)),
  );
  return {
    columns: Math.max(48, Math.floor(rawColumns * scale)),
    rows: Math.max(48, Math.floor(rawRows * scale)),
    dpr: Math.min(2, Math.max(1, globalThis.devicePixelRatio || 1)),
  };
}
export const EXPRESSIONS = {
  neutral: {},
  blink: { blinkLeft: 1, blinkRight: 1 },
  "soft-smile": { smile: 0.5, squint: 0.1, tilt: 0.08 },
  "bright-smile": { laugh: 0.8, squint: 0.25, tilt: -0.1 },
  "eyes-smile": { laugh: 1, tilt: 0.15 },
  wink: { blinkLeft: 1 },
  shy: { smile: 0.4, squint: 0.3, tilt: 0.55 },
  sad: { sad: 1, worry: 0.5, smile: -0.2, tilt: 0.15 },
  "mild-angry": { angry: 1, brow: -0.4, smile: -0.2 },
  smile: { smile: 0.65, squint: 0.12, tilt: 0.1 },
  amused: { laugh: 1, squint: 0.35, tilt: -0.22 },
  laugh: { laugh: 1, squint: 0.35, tilt: -0.22 },
  surprise: { surprise: 0.7, brow: 0.65, tilt: -0.1 },
  concerned: { smile: -0.26, worry: 0.7, brow: 0.1, tilt: 0.18 },
  pout: { pout: 0.8, squint: 0.08, tilt: -0.16 },
};
export const DEMO_EXPRESSIONS = [
  "bright-smile",
  "neutral",

  "surprise",
  "neutral",
  "pout",
  "neutral",
  "sad",
  "neutral",
  "mild-angry",
  "neutral",
  "eyes-smile",
  "neutral",
];

const KEYS = [
  "smile",
  "squint",
  "surprise",
  "worry",
  "pout",
  "brow",
  "tilt",
  "blinkLeft",
  "blinkRight",
  "sad",
  "angry",
  "laugh",
];
const zero = () => Object.fromEntries(KEYS.map((key) => [key, 0]));
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
export const EYE_ACTION_SECONDS = 0.3;
const easeEye = (value) => {
  value = Math.max(0, Math.min(1, value));
  return value * value * (3 - 2 * value);
};
function eyeActionPose(action, now) {
  if (!action) return { left: 0, right: 0 };
  const elapsed = Math.max(0, now - action.started);
  if (action.releasing) {
    const fade = 1 - easeEye(elapsed / 0.12);
    return { left: action.fromLeft * fade, right: action.fromRight * fade };
  }
  const left = action.strength,
    right = action.both ? action.strength : 0;
  if (elapsed < 0.1) {
    const t = easeEye(elapsed / 0.1);
    return {
      left: action.fromLeft + (left - action.fromLeft) * t,
      right: action.fromRight + (right - action.fromRight) * t,
    };
  }
  const fade = elapsed < 0.14 ? 1 : 1 - easeEye((elapsed - 0.14) / 0.16);
  return { left: left * fade, right: right * fade };
}
/** Exact critically damped spring. Commands retain position AND velocity at interruptions. */
export function createExpressionRig() {
  const current = zero(),
    velocity = zero();
  let target = zero(),
    previous = 0,
    expires = Infinity;
  let eyeAction = null;
  function step(dt) {
    if (dt <= 0) return;
    const speed = 3.8,
      decay = Math.exp(-speed * dt);
    for (const key of KEYS) {
      const offset = current[key] - target[key];
      const c = velocity[key] + speed * offset;
      current[key] = target[key] + (offset + c * dt) * decay;
      velocity[key] = (velocity[key] - speed * c * dt) * decay;
    }
  }
  function update(now) {
    now = Math.max(previous, now);
    if (expires <= now) {
      step(Math.max(0, expires - previous));
      previous = Math.max(previous, expires);
      target = zero();
      expires = Infinity;
    }
    step(now - previous);
    previous = now;
    const result = Object.fromEntries(KEYS.map((key) => [key, clamp(current[key], -1, 1)]));
    const eyes = eyeActionPose(eyeAction, now);
    result.blinkLeft = Math.max(result.blinkLeft, eyes.left);
    result.blinkRight = Math.max(result.blinkRight, eyes.right);
    if (eyeAction && now - eyeAction.started >= (eyeAction.releasing ? 0.12 : EYE_ACTION_SECONDS))
      eyeAction = null;
    return result;
  }
  return {
    update,
    setExpression(name, { strength = 1, duration = 5 } = {}, now = previous) {
      if (!Object.hasOwn(EXPRESSIONS, name)) throw new Error("Unknown expression");
      if (!Number.isFinite(strength) || !Number.isFinite(duration))
        throw new Error("Invalid expression options");
      const pose = update(now);
      if (name === "wink" || name === "blink") {
        eyeAction = {
          started: now,
          strength: clamp(strength, 0, 1),
          both: name === "blink",
          fromLeft: pose.blinkLeft,
          fromRight: pose.blinkRight,
        };
        return;
      }
      eyeAction =
        pose.blinkLeft > 0 || pose.blinkRight > 0
          ? { started: now, releasing: true, fromLeft: pose.blinkLeft, fromRight: pose.blinkRight }
          : null;
      target = zero();
      for (const key of KEYS) target[key] = (EXPRESSIONS[name][key] || 0) * clamp(strength, 0, 1);
      expires = now + clamp(duration, 0.3, 30);
    },
  };
}
const smooth = (x) => x * x * (3 - 2 * x);
const noise = (n) => {
  const v = Math.sin(n * 127.1 + 3.7) * 43758.5453;
  return v - Math.floor(v);
};
// Smooth irregular lip phrasing with long closed-lip rests, never invented mouth cavities.
export function articulationAt(seconds) {
  const t = seconds / 0.62,
    segment = Math.floor(t);
  const a = noise(segment),
    b = noise(segment + 1);
  return Math.max(0, (a + (b - a) * smooth(t - segment) - 0.46) / 0.54);
}
export function poseAt(seconds, speaking, reduced = false) {
  if (reduced) return { sway: 0, breath: 0, blink: 0, mouth: 0 };
  const blinkPhase = seconds % 5.37;
  return {
    sway: Math.sin(seconds * 0.65) * 0.003,
    breath: Math.sin(seconds * 1.8) * 0.002,
    blink: Math.max(0, 1 - Math.abs(blinkPhase - 4.12) / 0.16),
    mouth: speaking === true || speaking === "speaking" ? articulationAt(seconds) : 0,
  };
}
const falloff = (x, y, cx, cy, rx, ry) =>
  Math.exp(-2 * (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2));
// Fixed soft fields are cached per glyph, not recomputed for every animation frame.
export function createSampleField(x, y) {
  return {
    mouth: falloff(x, y, 0.503, 0.628, 0.075, 0.048),
    corners: falloff(x, y, 0.46, 0.628, 0.023, 0.03) + falloff(x, y, 0.546, 0.628, 0.023, 0.03),
    cheeks: falloff(x, y, 0.405, 0.55, 0.055, 0.06) + falloff(x, y, 0.6, 0.55, 0.055, 0.06),
    eyes: falloff(x, y, 0.428, 0.447, 0.046, 0.025) + falloff(x, y, 0.602, 0.447, 0.046, 0.025),
    brows: falloff(x, y, 0.424, 0.414, 0.048, 0.027) + falloff(x, y, 0.604, 0.414, 0.048, 0.027),
    innerBrows:
      falloff(x, y, 0.46, 0.418, 0.025, 0.023) + falloff(x, y, 0.568, 0.418, 0.025, 0.023),
  };
}
// Inverse-map the original texture, including lips/lids. No fabricated face colors or cavities.
export function samplePosition(
  x,
  y,
  pose,
  expression = {},
  field = createSampleField(x, y),
  out = {},
  textureMode = {},
) {
  const smile = expression.smile || 0,
    pout = expression.pout || 0;
  const surprise = expression.surprise || 0,
    squint = expression.squint || 0;
  const tilt = (expression.tilt || 0) * 0.012;
  const head = Math.max(0, 1 - y * y);
  const dx = x - 0.5,
    dy = y - 0.56;
  out.x = x - pose.sway * head + dy * tilt * head;
  out.y = y - dx * tilt * head - pose.breath * Math.max(0, (y - 0.68) / 0.32);
  // Lift corners and cheek texture together; lips stay closed and retain their original seam.
  out.y +=
    (textureMode.mouth ? 0 : 0.009 * smile * field.corners) +
    (textureMode.mouth ? 0 : 0.004 * Math.max(0, smile) * field.cheeks);
  out.x +=
    (x - 0.503) *
    (pout * 0.18 + surprise * 0.035 - smile * 0.045 + pose.mouth * 0.035) *
    (textureMode.mouth ? 0 : field.mouth);
  out.y -= (y - 0.628) * (pout * 0.15 + pose.mouth * 0.055) * (textureMode.mouth ? 0 : field.mouth);
  out.y +=
    (y - 0.447) *
    ((textureMode.eyes ? 0 : pose.blink * 5) +
      (textureMode.eyes ? 0 : squint * 0.8 - surprise * 0.22)) *
    field.eyes;
  out.y += textureMode.eyes
    ? 0
    : 0.008 * (expression.brow || 0) * field.brows +
      0.007 * (expression.worry || 0) * field.innerBrows;
  return out;
}
export function shouldAnimate({ visible, intersecting, active, reduced, ready }) {
  return visible && intersecting && active && !reduced && ready;
}
