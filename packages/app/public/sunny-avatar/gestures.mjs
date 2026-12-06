const ellipse = (x, y, cx, cy, rx, ry) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;

/** Same centered square as the glyph renderer; letterboxing is never interactive. */
export function portraitPoint(clientX, clientY, rect) {
  const size = Math.min(rect.width, rect.height);
  if (!Number.isFinite(size) || size <= 0) return null;
  const x = (clientX - rect.left - (rect.width - size) / 2) / size;
  const y = (clientY - rect.top - (rect.height - size) / 2) / size;
  return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
}

// Ellipses follow the exposed skin/hair in the registered portrait. Shoulder masks
// deliberately exclude green straps/clothing, hair and the surrounding matte.
const regions = {
  head: [0.5, 0.3, 0.24, 0.13],
  left_cheek: [0.39, 0.57, 0.075, 0.075],
  right_cheek: [0.63, 0.57, 0.075, 0.075],
  left_shoulder: [0.105, 0.9, 0.065, 0.08],
  right_shoulder: [0.895, 0.9, 0.065, 0.08],
};
// The narrow crown cap joins the forehead mask while excluding both cat ears.
const crown = [0.5, 0.205, 0.12, 0.115];
function insideEllipse(point, [cx, cy, rx, ry], tolerance) {
  return ellipse(point.x, point.y, cx, cy, rx + tolerance, ry + tolerance) <= 1;
}
function inside(point, region, tolerance = 0) {
  if (!point || !Number.isFinite(point.x + point.y)) return false;
  return (
    insideEllipse(point, regions[region], tolerance) ||
    (region === "head" && insideEllipse(point, crown, tolerance))
  );
}
export function gestureRegion(point) {
  return Object.keys(regions).find((region) => inside(point, region)) ?? null;
}

const keyboardTargets = {
  h: ["head_stroke", "head"],
  p: ["head_pat", "head"],
  c: ["cheek_poke", "left_cheek"],
  Enter: ["cheek_poke", "left_cheek"],
  " ": ["cheek_poke", "left_cheek"],
  a: ["cheek_stroke", "left_cheek"],
  d: ["cheek_stroke", "right_cheek"],
  j: ["shoulder_stroke", "left_shoulder"],
  k: ["shoulder_stroke", "right_shoulder"],
};
export function keyboardGesture(key) {
  if (!Object.hasOwn(keyboardTargets, key)) return null;
  const [kind, region] = keyboardTargets[key];
  return { kind, region, count: 1, durationMs: kind === "cheek_poke" ? 0 : 300 };
}

/** One completed action. Scroll/capture cancellation and leaving the region never submit. */
export function createGestureRecognizer(
  complete,
  contact = () => {},
  rejected = () => {},
  progress = () => {},
) {
  let enabled = false;
  let pending = null;
  const cancel = (pointerId) => {
    if (!pending || (pointerId !== undefined && pending.pointerId !== pointerId)) return;
    pending = null;
    contact(null);
    progress(null);
  };
  const track = (point) => {
    const dx = point.x - pending.last.x,
      dy = point.y - pending.last.y;
    pending.distance += Math.hypot(dx, dy);
    pending.excursion = Math.max(
      pending.excursion,
      Math.hypot(point.x - pending.origin.x, point.y - pending.origin.y),
    );
    if (Math.hypot(point.x - pending.anchor.x, point.y - pending.anchor.y) >= pending.slop / 2) {
      const vx = point.x - pending.anchor.x,
        vy = point.y - pending.anchor.y;
      const length = Math.hypot(vx, vy);
      if (
        pending.direction &&
        (vx * pending.direction.x + vy * pending.direction.y) / length < -0.5
      )
        pending.strokes = Math.min(8, pending.strokes + 1);
      pending.direction = { x: vx / length, y: vy / length };
      pending.anchor = point;
    }
    pending.last = point;
  };
  const report = (now) => {
    const stroke = pending.excursion >= pending.slop;
    let kind;
    if (pending.region === "head") kind = stroke ? "head_stroke" : "head_pat";
    else if (pending.region.endsWith("_shoulder")) kind = "shoulder_stroke";
    else kind = stroke ? "cheek_stroke" : "cheek_poke";
    progress({
      region: pending.region,
      kind,
      x: pending.last.x,
      y: pending.last.y,
      distance: pending.distance,
      count: stroke ? pending.strokes : 1,
      durationMs: Math.max(
        0,
        Math.min(5000, Math.round((Number.isFinite(now) ? now : pending.now) - pending.now)),
      ),
    });
  };
  return {
    setEnabled(value) {
      enabled = Boolean(value);
      if (!enabled) cancel();
    },
    begin(pointerId, point, now, portraitSize = 357) {
      if (!enabled || !Number.isFinite(now)) return false;
      if (pending) return false;
      const region = gestureRegion(point);
      if (!region) return false;
      // CSS pixels, independent of DPR and bounded on very small/large panes.
      const size = Number.isFinite(portraitSize) && portraitSize > 0 ? portraitSize : 357;
      pending = {
        pointerId,
        region,
        last: point,
        anchor: point,
        origin: { ...point },
        now,
        distance: 0,
        excursion: 0,
        slop: Math.max(8, Math.min(14, size * 0.025)) / size,
        tolerance: Math.min(8 / size, 0.025),
        direction: null,
        strokes: 1,
      };
      contact(region);
      report(now);
      return true;
    },
    move(pointerId, point, now) {
      if (!pending || pending.pointerId !== pointerId) return;
      if (!inside(point, pending.region, pending.tolerance)) {
        cancel();
        return;
      }
      track(point);
      report(now);
    },
    end(pointerId, point, now) {
      if (!pending || pointerId !== pending.pointerId) return false;
      if (!inside(point, pending.region, pending.tolerance)) {
        cancel();
        return false;
      }
      const elapsedMs = Math.round(now - pending.now);
      if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
        cancel();
        rejected();
        return false;
      }
      track(point);
      report(now);
      const action = pending;
      cancel();
      if (!enabled) return false;
      // Wire telemetry is bounded just like repetition count; a long caress remains valid.
      const durationMs = Math.min(5000, elapsedMs);
      const stroke = action.excursion >= action.slop;
      let kind;
      if (action.region === "head") kind = stroke ? "head_stroke" : "head_pat";
      else if (action.region.endsWith("_shoulder")) {
        if (!stroke) {
          rejected();
          return false;
        }
        kind = "shoulder_stroke";
      } else kind = stroke ? "cheek_stroke" : "cheek_poke";
      complete(
        { kind, region: action.region, count: stroke ? action.strokes : 1, durationMs },
        true,
      );
      return true;
    },
    key(key) {
      const gesture = keyboardGesture(key);
      if (!enabled || pending || !gesture) return false;
      complete(gesture, false);
      return true;
    },
    cancel,
  };
}

export function contactStrength(elapsed) {
  return (
    (0.25 + 0.75 * (1 - Math.exp(-elapsed / 0.045))) * Math.exp(-Math.max(0, elapsed - 1.2) / 0.2)
  );
}
/** Physical contact response, separate from semantic/manual expression coefficients. */
export function gestureFeedback(gesture, elapsed, reduced = false, held = false) {
  const zero = { sway: 0, cheek: 0, shoulder: 0, side: 0, blink: 0, tilt: 0 };
  if (!gesture || reduced || elapsed < 0) return zero;
  // A contact starts promptly, then releases smoothly; no multi-second held wink.
  const strength = held ? contactStrength(elapsed) : Math.exp(-elapsed / 0.16);
  if (strength < 0.005) return zero;
  const side = gesture.region.startsWith("left_") ? -1 : 1;
  if (gesture.kind === "shoulder_stroke")
    return {
      sway: -side * 0.003 * strength,
      cheek: 0,
      shoulder: strength,
      side,
      blink: 0.25 * strength,
      tilt: -side * 0.35 * strength,
    };
  const stroke = gesture.kind.endsWith("_stroke");
  const gentle = stroke || gesture.durationMs > 550;
  return gesture.region === "head"
    ? {
        sway: (gentle ? 0.0025 : 0.004) * strength,
        cheek: 0,
        shoulder: 0,
        side: 0,
        blink: (gentle ? 0.22 : 0.65) * strength,
        tilt: (gentle ? 0.35 : 0.65) * strength,
      }
    : {
        sway: -side * (gentle ? 0.004 : 0.009) * strength,
        cheek: (gentle ? 0.35 : 1) * strength,
        shoulder: 0,
        side,
        blink: (gentle ? 0.2 : 0.82) * strength,
        tilt: -side * (gentle ? 0.3 : 0.65) * strength,
      };
}

export function applyGestureSample(point, x, y, feedback) {
  if (feedback.shoulder) {
    const cx = feedback.side < 0 ? 0.105 : 0.895;
    const weight = Math.max(0, 1 - ellipse(x, y, cx, 0.915, 0.13, 0.1)) ** 2 * feedback.shoulder;
    point.y += weight * 0.012;
    point.x += feedback.side * weight * 0.003;
  }
  if (!feedback.cheek) return point;
  const cx = feedback.side < 0 ? 0.39 : 0.63;
  const weight = Math.max(0, 1 - ellipse(x, y, cx, 0.57, 0.11, 0.09)) ** 2 * feedback.cheek;
  point.x += feedback.side * weight * 0.01;
  point.y += weight * 0.005;
  return point;
}
