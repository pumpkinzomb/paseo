// Local tactile animation only: these are not inferred conversation emotions.
const profiles = {
  head: [
    { name: "relaxed", smile: 0.18, squint: 0.16, motion: 0.65, lean: -1 },
    { name: "bashful", smile: 0.24, squint: 0.12, motion: 0.8, lean: 1 },
    { name: "curious", smile: 0.06, brow: 0.2, surprise: 0.05, motion: 0.5, lean: -1 },
    { name: "content", smile: 0.12, squint: 0.25, motion: 0.55, lean: 1 },
  ],
  cheek: [
    { name: "playful", smile: 0.16, squint: 0.1, motion: 0.85 },
    { name: "curious", smile: 0.03, brow: 0.24, surprise: 0.08, motion: 0.65 },
    { name: "bashful", smile: 0.22, squint: 0.18, motion: 0.6 },
    { name: "soft-pout", pout: 0.18, squint: 0.04, motion: 0.75 },
  ],
  shoulder: [
    { name: "attentive", smile: 0.07, brow: 0.2, motion: 0.75 },
    { name: "relaxed", smile: 0.16, squint: 0.12, motion: 0.55 },
    { name: "bashful", smile: 0.2, squint: 0.08, motion: 0.65 },
    { name: "curious", smile: 0.04, brow: 0.14, surprise: 0.06, motion: 0.5 },
  ],
};
const channels = ["smile", "squint", "brow", "surprise", "pout"];
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const zero = () => Object.fromEntries(channels.map((key) => [key, 0]));

/** Bounded per-canvas history. Random choice excludes the previous profile in that region. */
export function createTouchResponse(random = Math.random) {
  const previous = new Map();
  return (region) => {
    let group = "cheek";
    if (region === "head") group = "head";
    else if (region.endsWith("_shoulder")) group = "shoulder";
    const options = profiles[group];
    const last = previous.get(region);
    const candidates = options.filter((_, index) => index !== last);
    const value = random();
    const choice =
      candidates[
        Math.floor(clamp(Number.isFinite(value) ? value : 0, 0, 0.999999) * candidates.length)
      ];
    previous.set(region, options.indexOf(choice));
    return { ...choice };
  };
}

/** Continuous onset/release, with no frozen face during a long stationary press. */
export function touchResponseAt(profile, elapsed, held, reduced = false) {
  if (!profile || reduced || !Number.isFinite(elapsed) || elapsed < 0) return zero();
  const strength = held
    ? (1 - Math.exp(-elapsed / 0.12)) * Math.exp(-Math.max(0, elapsed - 1.2) / 0.4)
    : Math.exp(-elapsed / 0.24);
  return Object.fromEntries(channels.map((key) => [key, (profile[key] ?? 0) * strength]));
}

/** Respect explicit expressions and fade tactile expression back in as they relax. */
export function blendTouchExpression(expression, response) {
  const weight = 1 - clamp(Math.max(0, ...Object.values(expression).map(Math.abs)) / 0.08, 0, 1);
  if (!weight) return expression;
  const result = { ...expression };
  for (const key of channels)
    result[key] = clamp((expression[key] ?? 0) + (response[key] ?? 0) * weight, -1, 1);
  return result;
}

/** Frame-rate independent low-pass filter. The caller owns time; no timers or RAFs. */
export function smoothTouchFeedback(current, target, dt) {
  const mix = 1 - Math.exp(-clamp(Number.isFinite(dt) ? dt : 0, 0, 0.1) / 0.07);
  for (const key of Object.keys(target)) {
    if (key === "side") current[key] = target[key];
    else current[key] = (current[key] ?? 0) + (target[key] - (current[key] ?? 0)) * mix;
  }
  return current;
}

/** Hand-following is bounded to a few pixels and never changes the remote action. */
export function followTouchFeedback(target, sample, region) {
  if (!sample) return;
  let center = region.startsWith("left_") ? 0.39 : 0.63;
  if (region === "head") center = 0.5;
  if (region.endsWith("_shoulder")) center = region.startsWith("left_") ? 0.105 : 0.895;
  target.sway += clamp((sample.x - center) * 0.025, -0.003, 0.003);
  target.tilt += clamp((sample.x - center) * 0.5, -0.08, 0.08);
}

export function scaleTouchFeedback(target, profile, release = 1) {
  const scale = (profile?.motion ?? 1) * release;
  for (const key of ["sway", "cheek", "shoulder", "blink", "tilt"]) target[key] *= scale;
  const lean = profile?.lean ?? 1;
  target.tilt *= lean;
  target.sway *= lean;
  return target;
}

/** Caresses/long holds relax the selected profile; the hand's duration/count are not pressure. */
export function shapeTouchProfile(profile, gesture, heldFor = 0) {
  if (!profile || !gesture) return profile;
  const duration = Math.max(gesture.durationMs ?? 0, Math.max(0, heldFor) * 1000);
  const stroke = gesture.kind.endsWith("_stroke");
  const gentle = stroke ? 1 : clamp((duration - 300) / 600, 0, 1);
  const repetitions = clamp(((gesture.count ?? 1) - 1) / 7, 0, 1);
  return {
    ...profile,
    smile: (profile.smile ?? 0) + gentle * (0.04 + repetitions * 0.03),
    squint: (profile.squint ?? 0) + gentle * 0.06,
    brow: (profile.brow ?? 0) * (1 - gentle * 0.65),
    surprise: (profile.surprise ?? 0) * (1 - gentle * 0.8),
    pout: (profile.pout ?? 0) * (1 - gentle * 0.65),
  };
}

/** A brief, completed tap can settle into an expression after the finger has already lifted. */
export function touchAfterglow(profile, gesture, elapsed) {
  if (!profile || !gesture || !Number.isFinite(elapsed) || elapsed <= 0) return zero();
  const tap = gesture.kind === "head_pat" || gesture.kind === "cheek_poke";
  if (!tap || gesture.durationMs > 550) return zero();
  const phase = elapsed / 0.12;
  const strength = 0.55 * phase * Math.exp(1 - phase);
  return Object.fromEntries(channels.map((key) => [key, (profile[key] ?? 0) * strength]));
}
