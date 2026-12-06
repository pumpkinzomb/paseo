import { test } from "node:test";
import assert from "node:assert/strict";
import {
  portraitPoint,
  gestureRegion,
  keyboardGesture,
  createGestureRecognizer,
  gestureFeedback,
  applyGestureSample,
} from "./gestures.mjs";
import {
  gridFor,
  glyphForLight,
  shouldDrawGlyph,
  poseAt,
  samplePosition,
  shouldAnimate,
  FRAME_MS,
  DEMO_EXPRESSIONS,
  EYE_ACTION_SECONDS,
  createExpressionRig,
  EXPRESSIONS,
  articulationAt,
} from "./model.mjs";
test("avatar gestures hit only the contained portrait and exact head/cheek regions", () => {
  const rect = { left: 10, top: 20, width: 357, height: 675 };
  assert.equal(portraitPoint(180, 50, rect), null);
  assert.deepEqual(portraitPoint(188.5, 357.5, rect), { x: 0.5, y: 0.5 });
  assert.equal(gestureRegion({ x: 0.5, y: 0.3 }), "head");
  assert.equal(gestureRegion({ x: 0.39, y: 0.57 }), "left_cheek");
  assert.equal(gestureRegion({ x: 0.63, y: 0.57 }), "right_cheek");
  assert.equal(gestureRegion({ x: 0.5, y: 0.63 }), null);
});
test("completed strokes preserve repetitions; cancelled/hidden touches send nothing", () => {
  const events = [],
    rig = createGestureRecognizer((event) => events.push(event));
  const head = { x: 0.45, y: 0.3 },
    cheek = { x: 0.39, y: 0.57 };
  assert.equal(rig.begin(1, head, 0), false);
  rig.setEnabled(true);
  rig.begin(1, head, 0);
  rig.move(1, { x: 0.55, y: 0.3 });
  rig.move(1, head);
  assert.equal(events.length, 0);
  assert.equal(rig.end(1, head, 300), true);
  assert.deepEqual(events.pop(), {
    kind: "head_stroke",
    region: "head",
    count: 2,
    durationMs: 300,
  });
  rig.begin(1, cheek, 1000);
  rig.move(1, { x: 0.44, y: 0.57 });
  rig.end(1, cheek, 1200);
  assert.equal(events.pop().kind, "cheek_stroke");
  rig.begin(1, head, 2000);
  rig.move(1, { x: 0.5, y: 0.5 });
  rig.end(1, head, 2300);
  rig.begin(1, cheek, 3000);
  rig.cancel();
  rig.end(1, cheek, 3100);
  rig.begin(1, cheek, 4000);
  rig.setEnabled(false);
  rig.end(1, cheek, 4100);
  assert.deepEqual(events, []);
  rig.setEnabled(true);
  rig.begin(1, cheek, 5000);
  assert.equal(rig.begin(2, cheek, 5001), false);
  assert.equal(rig.end(1, cheek, 5200), true);
  assert.equal(events.pop().kind, "cheek_poke");
  rig.begin(1, cheek, 6000);
  rig.end(1, cheek, 6100);
  assert.deepEqual(events, [
    { kind: "cheek_poke", region: "left_cheek", count: 1, durationMs: 100 },
  ]);
});
test("keyboard gestures remain semantic without motion and tactile reactions stay bounded/local", () => {
  const events = [],
    input = createGestureRecognizer((event) => events.push(event));
  input.setEnabled(true);
  assert.equal(input.key("h"), true);
  assert.equal(input.key("Enter"), true);
  assert.equal(input.key("Escape"), false);
  const poke = events[1];
  assert.deepEqual(gestureFeedback(poke, 0.3, true), {
    sway: 0,
    cheek: 0,
    shoulder: 0,
    side: 0,
    blink: 0,
    tilt: 0,
  });
  assert.deepEqual(gestureFeedback(poke, 1), {
    sway: 0,
    cheek: 0,
    shoulder: 0,
    side: 0,
    blink: 0,
    tilt: 0,
  });
  const feedback = gestureFeedback(poke, 0.3);
  const point = applyGestureSample({ x: 0.39, y: 0.57 }, 0.39, 0.57, feedback);
  assert.ok(Math.abs(point.x - 0.39) <= 0.01 + 1e-10 && Math.abs(point.y - 0.57) <= 0.005 + 1e-10);
  assert.deepEqual(applyGestureSample({ x: 0.63, y: 0.57 }, 0.63, 0.57, feedback), {
    x: 0.63,
    y: 0.57,
  });
  assert.deepEqual(applyGestureSample({ x: 0.5, y: 0.2 }, 0.5, 0.2, feedback), { x: 0.5, y: 0.2 });
});
test("contact acknowledgment precedes completion and cancellation never submits", () => {
  const sent = [],
    contact = [];
  const input = createGestureRecognizer(
    (event) => sent.push(event),
    (region) => contact.push(region),
  );
  input.setEnabled(true);
  input.begin(1, { x: 0.39, y: 0.57 }, 0);
  assert.equal(contact.at(-1), "left_cheek");
  assert.equal(sent.length, 0);
  input.cancel();
  assert.equal(contact.at(-1), null);
  input.end(1, { x: 0.39, y: 0.57 }, 100);
  assert.equal(sent.length, 0);
  input.begin(1, { x: 0.39, y: 0.57 }, 200);
  input.end(1, { x: 0.39, y: 0.57 }, 300);
  assert.equal(sent.length, 1);
  assert.equal(contact.at(-1), null);
  const held = gestureFeedback(sent[0], 0.08, false, true);
  assert.ok(held.blink > 0.35 && held.cheek > 0.8);
  assert.ok(Math.abs(held.sway) <= 0.009 && Math.abs(held.tilt) <= 0.65);
  assert.ok(gestureFeedback(sent[0], 3, false, true).blink < 0.001);
});
test("passive moves and repeated capture loss do not restart contact/release", () => {
  const contact = [],
    sent = [];
  const input = createGestureRecognizer(
    (event) => sent.push(event),
    (region) => contact.push(region),
  );
  input.setEnabled(true);
  input.move(1, { x: 0.4, y: 0.57 });
  input.cancel();
  input.setEnabled(true);
  assert.deepEqual(contact, []);
  input.begin(1, { x: 0.39, y: 0.57 }, 0);
  input.end(1, { x: 0.39, y: 0.57 }, 108);
  input.cancel();
  input.move(1, { x: 0.5, y: 0.57 });
  input.setEnabled(false);
  assert.deepEqual(contact, ["left_cheek", null]);
  assert.equal(sent.length, 1);
});
test("density stays bounded for narrow and giant panes", () => {
  for (const [w, h] of [
    [0, 0],
    [240, 400],
    [640, 640],
    [10000, 10000],
  ]) {
    const grid = gridFor(w, h);
    assert.ok(grid.columns >= 48 && grid.columns <= 240);
    assert.ok(grid.rows >= 48 && grid.rows <= 240);
    assert.ok(grid.dpr <= 2);
    assert.ok(grid.columns * grid.rows <= 40000);
  }
  assert.equal(FRAME_MS, 50);
});
test("closed-lip speech has irregular rests; reduced motion is neutral", () => {
  assert.deepEqual(poseAt(4.12, true, true), { sway: 0, breath: 0, blink: 0, mouth: 0 });
  assert.equal(poseAt(1, false).mouth, 0);
  assert.ok(poseAt(4.12, false).blink > 0.99);
  const speech = Array.from({ length: 200 }, (_, i) => articulationAt(i * 0.1));
  assert.ok(speech.every((v) => v >= 0 && v <= 1));
  assert.ok(speech.filter((v) => v === 0).length > 35);
  assert.notEqual(articulationAt(1), articulationAt(2));
});
test("expression commands and interruptions preserve the current pose", () => {
  const rig = createExpressionRig();
  rig.setExpression("smile", { duration: 5 }, 0);
  assert.equal(rig.update(0).smile, 0);
  const before = rig.update(0.7);
  rig.setExpression("concerned", { duration: 3 }, 0.7);
  assert.deepEqual(rig.update(0.7), before);
  assert.ok(Math.abs(rig.update(0.700001).smile - before.smile) < 0.00001);
  const boundary = rig.update(3.7);
  assert.ok(Math.abs(rig.update(3.700001).worry - boundary.worry) < 0.00001);
  assert.ok(Math.abs(rig.update(20).worry) < 0.00001);
});
test("coefficients remain bounded for interrupted commands and expire to neutral", () => {
  const rig = createExpressionRig();
  let time = 0;
  for (const name of Object.keys(EXPRESSIONS)) {
    rig.setExpression(name, { strength: 10, duration: 0.6 }, time);
    for (let n = 0; n < 30; n++) {
      time += 0.05;
      assert.ok(
        Object.values(rig.update(time)).every((v) => Number.isFinite(v) && Math.abs(v) <= 1),
      );
    }
  }
  assert.ok(Object.values(rig.update(time + 10)).every((v) => Math.abs(v) < 0.0001));
  assert.throws(() => rig.setExpression("foreign"));
  assert.throws(() => rig.setExpression("smile", { strength: NaN }));
});
test("texture warp stays local, finite and small without opening a cavity", () => {
  const still = poseAt(0, false, true);
  for (const expression of Object.values(EXPRESSIONS)) {
    const local = { ...expression, tilt: 0 };
    const outside = samplePosition(0.1, 0.1, still, local);
    assert.ok(Math.abs(outside.x - 0.1) < 1e-10 && Math.abs(outside.y - 0.1) < 1e-10);
    for (let y = 0.32; y < 0.73; y += 0.02)
      for (let x = 0.32; x < 0.72; x += 0.02) {
        const p = samplePosition(x, y, still, expression);
        assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
        assert.ok(Math.abs(p.x - x) < 0.018 && Math.abs(p.y - y) < 0.025);
      }
  }
  const lip = samplePosition(0.503, 0.628, { ...still, mouth: 1 }, {});
  assert.equal(lip.x, 0.503);
  assert.equal(lip.y, 0.628);
  const mouthEdge = samplePosition(0.503, 0.64, { ...still, mouth: 1 }, {});
  assert.ok(Math.abs(mouthEdge.y - 0.64) < 0.001);
  assert.deepEqual(samplePosition(0.3, 0.2, still), { x: 0.3, y: 0.2 });
});
test("each lifecycle gate independently stops continuous animation", () => {
  const gates = { visible: true, intersecting: true, active: true, reduced: false, ready: true };
  assert.equal(shouldAnimate(gates), true);
  for (const gate of ["visible", "intersecting", "active", "ready"])
    assert.equal(shouldAnimate({ ...gates, [gate]: false }), false);
  assert.equal(shouldAnimate({ ...gates, reduced: true }), false);
});

test("default glyph coverage never encodes luminance twice", () => {
  for (let light = 0; light <= 255; light++) assert.equal(glyphForLight(light), "@");
  assert.equal(glyphForLight(0, "retro"), ".");
  assert.equal(glyphForLight(255, "retro"), "@");
});

test("near-black green matte is omitted without removing hair highlights", () => {
  for (const light of [4.01, 5.65, 6.65, 7.58, 8]) assert.equal(shouldDrawGlyph(light), false);
  for (const light of [9, 23.28, 46.5, 63.64, 180]) assert.equal(shouldDrawGlyph(light), true);
});

test("wink closes and returns neutral in 300ms without a held pose or other-face coupling", () => {
  const rig = createExpressionRig();
  rig.setExpression("wink", { duration: 30 }, 0);
  assert.equal(EYE_ACTION_SECONDS, 0.3);
  for (const [time, level] of [
    [0, 0],
    [0.05, 0.5],
    [0.1, 1],
    [0.14, 1],
    [0.22, 0.5],
    [0.3, 0],
    [5, 0],
  ]) {
    const pose = rig.update(time);
    assert.ok(Math.abs(pose.blinkLeft - level) < 1e-9);
    assert.equal(pose.blinkRight, 0);
    assert.equal(pose.smile, 0);
    assert.equal(pose.tilt, 0);
  }
  assert.equal(DEMO_EXPRESSIONS.includes("wink"), false);
  assert.ok(poseAt(4.12, false).blink > 0.99); // ordinary idle blink remains bilateral downstream
});
test("new expression cancels a wink with a continuous short reopening", () => {
  const rig = createExpressionRig();
  rig.setExpression("wink", {}, 0);
  const before = rig.update(0.05).blinkLeft;
  rig.setExpression("neutral", {}, 0.05);
  assert.equal(rig.update(0.05).blinkLeft, before);
  assert.ok(Math.abs(rig.update(0.11).blinkLeft - before * 0.5) < 1e-9);
  assert.ok(rig.update(0.17).blinkLeft < 1e-9);
  assert.equal(rig.update(2).blinkLeft, 0);
});
test("bilateral explicit blink is symmetric and wink preserves its underlying expression", () => {
  const blink = createExpressionRig();
  blink.setExpression("blink", {}, 0);
  const both = blink.update(0.1);
  assert.equal(both.blinkLeft, 1);
  assert.equal(both.blinkRight, 1);
  const control = createExpressionRig(),
    wink = createExpressionRig();
  control.setExpression("smile", { duration: 10 }, 0);
  wink.setExpression("smile", { duration: 10 }, 0);
  wink.setExpression("wink", {}, 2);
  for (const t of [2, 2.05, 2.1, 2.3, 3]) {
    const a = control.update(t),
      b = wink.update(t);
    for (const key of Object.keys(a))
      if (!key.startsWith("blink")) assert.ok(Math.abs(a[key] - b[key]) < 1e-9);
  }
});

test("natural touches use 2D paths, bounded CSS slop and exposed shoulder masks", () => {
  for (const size of [240, 357, 464, 1000]) {
    const sent = [],
      rejected = [];
    const input = createGestureRecognizer(
      (v) => sent.push(v),
      () => {},
      () => rejected.push(true),
    );
    input.setEnabled(true);
    input.begin(1, { x: 0.5, y: 0.3 }, 0, size);
    input.end(1, { x: 0.5 + 2 / size, y: 0.3 }, 80);
    assert.equal(sent.pop().kind, "head_pat");
    input.begin(1, { x: 0.5, y: 0.24 }, 100, size);
    input.move(1, { x: 0.5, y: 0.28 });
    input.move(1, { x: 0.5, y: 0.33 });
    input.end(1, { x: 0.5, y: 0.33 }, 300);
    assert.equal(sent.pop().kind, "head_stroke");
    for (const [region, x] of [
      ["left_shoulder", 0.105],
      ["right_shoulder", 0.895],
    ]) {
      input.begin(1, { x, y: 0.88 }, 400, size);
      input.move(1, { x, y: 0.92 });
      input.end(1, { x, y: 0.95 }, 700);
      const action = sent.pop();
      assert.equal(action.kind, "shoulder_stroke");
      assert.equal(action.region, region);
      const feedback = gestureFeedback(action, 0.1, false, true);
      assert.ok(feedback.shoulder > 0.9 && feedback.cheek === 0 && feedback.blink < 0.3);
      const moved = applyGestureSample({ x, y: 0.915 }, x, 0.915, feedback);
      assert.ok(moved.y > 0.915 && moved.y - 0.915 <= 0.012);
      assert.deepEqual(applyGestureSample({ x: 0.5, y: 0.57 }, 0.5, 0.57, feedback), {
        x: 0.5,
        y: 0.57,
      });
      assert.equal(gestureFeedback(action, 0.1, true).shoulder, 0);
    }
    input.begin(1, { x: 0.105, y: 0.915 }, 800, size);
    input.end(1, { x: 0.105, y: 0.915 }, 900);
    assert.equal(rejected.length, 1);
    assert.equal(sent.length, 0);
    input.begin(1, { x: 0.5, y: 0.3 }, 1000, size);
    input.move(1, { x: 0.5, y: 0.8 });
    input.end(1, { x: 0.5, y: 0.3 }, 1300);
    assert.equal(sent.length, 0); // leaving and returning is not a completed touch
    input.move(1, { x: 0.5, y: 0.3 });
    input.cancel();
    assert.equal(rejected.length, 1); // passive/cancelled motion never nags
  }
  for (const p of [
    { x: 0.5, y: 0.98 },
    { x: 0.19, y: 0.9 },
    { x: 0.81, y: 0.9 },
    { x: 0.02, y: 0.85 },
  ])
    assert.equal(gestureRegion(p), null); // clothes, straps, matte
});

test("keyboard equivalents preserve each action and side without invented intent", () => {
  for (const [key, kind, region] of [
    ["p", "head_pat", "head"],
    ["h", "head_stroke", "head"],
    ["a", "cheek_stroke", "left_cheek"],
    ["d", "cheek_stroke", "right_cheek"],
    ["j", "shoulder_stroke", "left_shoulder"],
    ["k", "shoulder_stroke", "right_shoulder"],
  ])
    assert.deepEqual(keyboardGesture(key), { kind, region, count: 1, durationMs: 300 });
  assert.equal(keyboardGesture("toString"), null);
});

test("tactile profiles vary without an immediate repeat and stay isolated per avatar/region", async () => {
  const { createTouchResponse, touchResponseAt, blendTouchExpression } =
    await import("./touch-response.mjs");
  const values = [0, 0.45, 0.99];
  const next = createTouchResponse(() => values.shift() ?? 0);
  const first = next("head"),
    second = next("head"),
    third = next("head");
  assert.notDeepEqual(first, second);
  assert.notDeepEqual(second, third);
  assert.notDeepEqual(first, third);
  assert.deepEqual(createTouchResponse(() => 0)("head"), first);
  const constant = createTouchResponse(() => 0);
  assert.equal(constant("left_cheek").name, "playful");
  assert.equal(constant("right_cheek").name, "playful");
  assert.equal(constant("left_shoulder").name, "attentive");
  let previous;
  for (let i = 0; i < 50; i++) {
    const profile = next("head");
    assert.notEqual(profile.name, previous);
    previous = profile.name;
  }
  assert.ok(Object.values(touchResponseAt(first, 0, true)).every((v) => v === 0));
  assert.ok(touchResponseAt(first, 0.4, true).smile > 0.1);
  assert.ok(touchResponseAt(first, 5, true).smile < 0.001);
  assert.ok(touchResponseAt(first, 3, false).smile < 0.001);
  for (const elapsed of [NaN, Infinity, -1])
    assert.ok(Object.values(touchResponseAt(first, elapsed, true)).every((v) => v === 0));
  assert.ok(Object.values(touchResponseAt(first, 0.3, true, true)).every((v) => v === 0));
  const explicit = { sad: 0.7, smile: -0.2 };
  assert.equal(blendTouchExpression(explicit, { smile: 0.24 }), explicit);
  assert.equal(blendTouchExpression({}, { smile: 0.24 }).smile, 0.24);
  const almostNeutral = blendTouchExpression({ smile: 0.04 }, { smile: 0.24 });
  assert.ok(Math.abs(almostNeutral.smile - 0.16) < 1e-10);
});

test("local progress tracks time, path and kind without emitting extra provider actions", () => {
  const samples = [],
    sent = [];
  const recognizer = createGestureRecognizer(
    (v) => sent.push(v),
    () => {},
    () => {},
    (v) => samples.push(v),
  );
  recognizer.setEnabled(true);
  recognizer.begin(1, { x: 0.5, y: 0.25 }, 100);
  assert.equal(samples.at(-1).kind, "head_pat");
  recognizer.move(1, { x: 0.5, y: 0.3 }, 400);
  assert.equal(samples.at(-1).kind, "head_stroke");
  assert.equal(samples.at(-1).durationMs, 300);
  assert.ok(samples.at(-1).distance > 0.04);
  assert.equal(sent.length, 0);
  recognizer.end(1, { x: 0.5, y: 0.34 }, 650);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].durationMs, 550);
  assert.equal(samples.at(-1), null);
  assert.equal("x" in sent[0], false); // local coordinates never widen the wire schema
  recognizer.begin(1, { x: 0.39, y: 0.57 }, 1000);
  recognizer.cancel();
  assert.equal(samples.at(-1), null);
  assert.equal(sent.length, 1);
});

test("strokes are gentler than pokes and frame-rate smoothing has bounded continuous decay", async () => {
  const { smoothTouchFeedback } = await import("./touch-response.mjs");
  const poke = gestureFeedback({ kind: "cheek_poke", region: "left_cheek" }, 0.1, false, true);
  const stroke = gestureFeedback({ kind: "cheek_stroke", region: "left_cheek" }, 0.1, false, true);
  assert.ok(stroke.cheek < poke.cheek && stroke.blink < poke.blink);
  const slow = {},
    fast = {};
  for (let i = 0; i < 10; i++)
    smoothTouchFeedback(slow, { blink: 0.5, tilt: -0.3, side: -1 }, 0.05);
  for (let i = 0; i < 50; i++)
    smoothTouchFeedback(fast, { blink: 0.5, tilt: -0.3, side: -1 }, 0.01);
  assert.ok(Math.abs(slow.blink - fast.blink) < 1e-10);
  assert.ok(Math.abs(slow.tilt - fast.tilt) < 1e-10);
  const before = slow.blink;
  smoothTouchFeedback(slow, { blink: 0, tilt: 0, side: -1 }, 0.05);
  assert.ok(slow.blink < before && slow.blink > 0);
  for (let i = 0; i < 50; i++) smoothTouchFeedback(slow, { blink: 0, tilt: 0, side: -1 }, 0.05);
  assert.ok(slow.blink < 0.00001);
  assert.equal(slow.side, -1);
});

test("long strokes remain valid with bounded telemetry and invalid clocks submit nothing", () => {
  const sent = [],
    rejected = [];
  const input = createGestureRecognizer(
    (v) => sent.push(v),
    () => {},
    () => rejected.push(true),
  );
  input.setEnabled(true);
  input.begin(1, { x: 0.5, y: 0.25 }, 0);
  input.move(1, { x: 0.5, y: 0.34 }, 8000);
  assert.equal(input.end(1, { x: 0.5, y: 0.34 }, 9000), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "head_stroke");
  assert.equal(sent[0].durationMs, 5000);
  input.begin(1, { x: 0.5, y: 0.3 }, 10000);
  assert.equal(input.end(1, { x: 0.5, y: 0.3 }, NaN), false);
  assert.equal(sent.length, 1);
  assert.equal(rejected.length, 1);
});

test("pointer completion and keyboard actions carry separate local reaction origins", () => {
  const sources = [];
  const input = createGestureRecognizer((_event, fromContact) => sources.push(fromContact));
  input.setEnabled(true);
  input.begin(1, { x: 0.5, y: 0.3 }, 0);
  input.end(1, { x: 0.5, y: 0.3 }, 50);
  input.key("p");
  assert.deepEqual(sources, [true, false]);
});

test("profile motion varies head lean without changing contact side or exceeding its bounds", async () => {
  const { scaleTouchFeedback, followTouchFeedback } = await import("./touch-response.mjs");
  const base = { sway: 0.004, cheek: 0, shoulder: 0, side: 0, blink: 0.65, tilt: 0.65 };
  const result = scaleTouchFeedback({ ...base }, { motion: 0.5, lean: -1 }, 0.8);
  assert.ok(Math.abs(result.tilt + 0.26) < 1e-10);
  assert.equal(result.side, 0);
  assert.ok(Math.abs(result.blink - 0.26) < 1e-10);
  followTouchFeedback(result, { x: 0.74 }, "head");
  assert.ok(Math.abs(result.sway) < 0.01 && Math.abs(result.tilt) < 0.65);
  for (const [region, x] of [
    ["left_shoulder", 0.105],
    ["right_shoulder", 0.895],
  ]) {
    const target = { sway: 0, tilt: 0 };
    followTouchFeedback(target, { x }, region);
    assert.deepEqual(target, { sway: 0, tilt: 0 });
  }
});

test("stationary finger jitter never turns a poke into a stroke", () => {
  for (const size of [240, 357, 1000]) {
    const actions = [];
    const input = createGestureRecognizer((action) => actions.push(action));
    input.setEnabled(true);
    input.begin(1, { x: 0.39, y: 0.57 }, 0, size);
    for (let i = 0; i < 120; i++)
      input.move(1, { x: 0.39 + (i % 2 ? 1 : -1) / size, y: 0.57 }, i * 5);
    input.end(1, { x: 0.39, y: 0.57 }, 650);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].kind, "cheek_poke");
    assert.equal(actions[0].count, 1);
  }
});

test("keyboard actions do not replace or double-submit a held pointer gesture", () => {
  const sent = [];
  const input = createGestureRecognizer((action) => sent.push(action));
  input.setEnabled(true);
  input.begin(1, { x: 0.5, y: 0.3 }, 0);
  assert.equal(input.key("h"), false);
  assert.equal(sent.length, 0);
  input.end(1, { x: 0.5, y: 0.3 }, 100);
  assert.equal(sent.length, 1);
  assert.equal(input.key("h"), true);
  assert.equal(sent.length, 2);
});

test("slow repeated caresses differ from quick pokes without mutating profile or wire data", async () => {
  const { createTouchResponse, shapeTouchProfile } = await import("./touch-response.mjs");
  const profile = createTouchResponse(() => 0.3)("left_cheek");
  const before = { ...profile };
  const poke = { kind: "cheek_poke", region: "left_cheek", durationMs: 80, count: 1 };
  const stroke = { ...poke, kind: "cheek_stroke", durationMs: 1200, count: 4 };
  const quick = shapeTouchProfile(profile, poke);
  const gentle = shapeTouchProfile(profile, stroke);
  const held = shapeTouchProfile(profile, poke, 1.2);
  assert.ok(gentle.smile > quick.smile && gentle.squint > quick.squint);
  assert.ok(gentle.brow < quick.brow && gentle.surprise < quick.surprise);
  assert.ok(held.smile > quick.smile);
  assert.deepEqual(profile, before);
  assert.deepEqual(poke, { kind: "cheek_poke", region: "left_cheek", durationMs: 80, count: 1 });
});

test("completed short taps have a bounded afterglow that starts and ends at neutral", async () => {
  const { touchAfterglow } = await import("./touch-response.mjs");
  const profile = { smile: 0.24, brow: 0.2 };
  const gesture = { kind: "cheek_poke", durationMs: 50 };
  assert.ok(Object.values(touchAfterglow(profile, gesture, 0)).every((v) => v === 0));
  assert.ok(touchAfterglow(profile, gesture, 0.12).smile > 0.1);
  assert.ok(touchAfterglow(profile, gesture, 2).smile < 0.00001);
  assert.ok(
    Object.values(touchAfterglow(profile, { kind: "cheek_stroke", durationMs: 50 }, 0.12)).every(
      (v) => v === 0,
    ),
  );
  for (const t of [NaN, Infinity, -1])
    assert.ok(Object.values(touchAfterglow(profile, gesture, t)).every((v) => v === 0));
});

test("invalid contact clocks never leak NaN into the live renderer samples", () => {
  const samples = [],
    rejected = [];
  const input = createGestureRecognizer(
    () => {},
    () => {},
    () => rejected.push(true),
    (sample) => samples.push(sample),
  );
  input.setEnabled(true);
  assert.equal(input.begin(1, { x: 0.5, y: 0.3 }, NaN), false);
  input.begin(1, { x: 0.5, y: 0.3 }, 0);
  input.move(1, { x: 0.5, y: 0.32 }, NaN);
  assert.equal(input.end(1, { x: 0.5, y: 0.32 }, NaN), false);
  assert.ok(samples.filter(Boolean).every((sample) => Number.isFinite(sample.durationMs)));
  assert.equal(samples.at(-1), null);
  assert.equal(rejected.length, 1);
});

test("ignores foreign pointers until the owner releases or cancels contact", () => {
  const actions = [];
  const contacts = [];
  const input = createGestureRecognizer(
    (action) => actions.push(action.kind),
    (region) => contacts.push(region),
  );
  const start = { x: 0.5, y: 0.3 };
  const end = { x: 0.57, y: 0.3 };
  input.setEnabled(true);
  assert.equal(input.begin(1, start, 0), true);
  assert.equal(input.begin(2, start, 10), false);
  input.move(2, null, 20);
  assert.equal(input.end(2, null, 25), false);
  input.cancel(2);
  assert.deepEqual(contacts, ["head"]);
  assert.equal(input.end(1, end, 50), true);
  assert.deepEqual(actions, ["head_stroke"]);

  for (const pointerId of [1, undefined]) {
    assert.equal(input.begin(1, start, 60), true);
    input.cancel(pointerId);
    assert.equal(contacts.at(-1), null);
    assert.equal(input.end(1, end, 90), false);
    assert.deepEqual(actions, ["head_stroke"]);
  }
});

test("visible crown and upper exposed shoulders start natural strokes without admitting ears or straps", () => {
  for (const [region, points] of [
    [
      "head",
      [
        { x: 0.5, y: 0.12 },
        { x: 0.5, y: 0.18 },
        { x: 0.51, y: 0.28 },
      ],
    ],
    [
      "left_shoulder",
      [
        { x: 0.105, y: 0.835 },
        { x: 0.105, y: 0.87 },
        { x: 0.105, y: 0.94 },
      ],
    ],
    [
      "right_shoulder",
      [
        { x: 0.895, y: 0.835 },
        { x: 0.895, y: 0.87 },
        { x: 0.895, y: 0.94 },
      ],
    ],
  ]) {
    const actions = [];
    const recognizer = createGestureRecognizer((action) => actions.push(action));
    recognizer.setEnabled(true);
    assert.equal(recognizer.begin(1, points[0], 0, 300), true, region);
    recognizer.move(1, points[1], 100);
    recognizer.end(1, points[2], 300);
    assert.equal(actions.length, 1, region);
    assert.equal(actions[0].region, region);
    assert.equal(actions[0].kind, region === "head" ? "head_stroke" : "shoulder_stroke");
  }
  for (const point of [
    { x: 0.31, y: 0.08 },
    { x: 0.69, y: 0.08 },
    { x: 0.4, y: 0.12 },
    { x: 0.6, y: 0.12 },
    { x: 0.5, y: 0.04 },
    { x: 0.18, y: 0.84 },
    { x: 0.82, y: 0.84 },
    { x: 0.5, y: 0.98 },
    { x: 0.015, y: 0.83 },
  ])
    assert.equal(gestureRegion(point), null, JSON.stringify(point));
});

test("portrait coordinates stay aligned through letterboxing, CSS scale and scrolled bounds", () => {
  for (const [width, height] of [
    [240, 600],
    [600, 240],
    [180, 180],
    [357, 675],
  ])
    for (const zoom of [0.8, 1, 1.25, 2]) {
      const rect = { left: 113, top: -49, width: width * zoom, height: height * zoom };
      const side = Math.min(rect.width, rect.height);
      for (const point of [
        { x: 0.5, y: 0.12 },
        { x: 0.39, y: 0.57 },
        { x: 0.895, y: 0.835 },
      ]) {
        const clientX = rect.left + (rect.width - side) / 2 + point.x * side;
        const clientY = rect.top + (rect.height - side) / 2 + point.y * side;
        const actual = portraitPoint(clientX, clientY, rect);
        assert.ok(Math.abs(actual.x - point.x) < 1e-12);
        assert.ok(Math.abs(actual.y - point.y) < 1e-12);
      }
      if (rect.height > rect.width)
        assert.equal(portraitPoint(rect.left + side / 2, rect.top + 1, rect), null);
      if (rect.width > rect.height)
        assert.equal(portraitPoint(rect.left + 1, rect.top + side / 2, rect), null);
    }
});

test("small boundary jitter is tolerated only after a valid contact and real exits stay cancelled", () => {
  for (const size of [180, 300, 600, 1000]) {
    const actions = [];
    const input = createGestureRecognizer((action) => actions.push(action));
    input.setEnabled(true);
    const start = { x: 0.464, y: 0.57 };
    assert.equal(input.begin(1, start, 0, size), true);
    input.move(1, { x: start.x + 3 / size, y: 0.57 }, 50);
    input.end(1, start, 100);
    assert.equal(actions.length, 1);
    assert.equal(input.begin(1, { x: 0.48, y: 0.57 }, 200, size), false);
    input.begin(1, start, 300, size);
    input.move(1, { x: 0.55, y: 0.57 }, 350);
    input.move(1, start, 400);
    input.end(1, start, 450);
    assert.equal(actions.length, 1);
  }
});

test("rendered cheek motion can put a valid visible contact outside a static mask", () => {
  const display = { x: 0.474, y: 0.57 };
  const feedback = gestureFeedback(
    { kind: "cheek_poke", region: "left_cheek", count: 1, durationMs: 100 },
    1,
    false,
    true,
  );
  const pose = { sway: 0.003 + feedback.sway, breath: 0, blink: 0, mouth: 0 };
  const source = samplePosition(
    display.x,
    display.y,
    pose,
    { tilt: feedback.tilt },
    undefined,
    {},
    { eyes: true, mouth: true },
  );
  applyGestureSample(source, display.x, display.y, feedback);
  assert.equal(gestureRegion(display), null);
  assert.equal(gestureRegion(source), "left_cheek");
  assert.ok(source.x < 0.465 && source.x > 0.46);
});

test("classifies boundary exits, outside starts and stationary shoulder taps without inventing actions", () => {
  const actions = [],
    contacts = [],
    rejected = [];
  const recognizer = createGestureRecognizer(
    (action) => actions.push(action),
    (region) => contacts.push(region),
    () => rejected.push(true),
  );
  recognizer.setEnabled(true);
  assert.equal(recognizer.begin(1, { x: 0.39, y: 0.57 }, 0, 357), true);
  recognizer.move(1, { x: 0.5, y: 0.57 }, 100);
  recognizer.move(1, { x: 0.39, y: 0.57 }, 150);
  assert.equal(recognizer.end(1, { x: 0.39, y: 0.57 }, 200), false);
  assert.deepEqual(actions, []);
  assert.deepEqual(contacts, ["left_cheek", null]);
  assert.deepEqual(rejected, []);
  assert.equal(recognizer.begin(2, { x: 0.5, y: 0.57 }, 250, 357), false);
  recognizer.move(2, { x: 0.39, y: 0.57 }, 300);
  assert.equal(recognizer.end(2, { x: 0.39, y: 0.57 }, 350), false);
  assert.equal(recognizer.begin(3, { x: 0.105, y: 0.9 }, 400, 357), true);
  assert.equal(recognizer.end(3, { x: 0.105, y: 0.9 }, 450), false);
  assert.deepEqual(rejected, [true]);
  assert.deepEqual(actions, []);
  assert.equal(recognizer.begin(4, { x: 0.39, y: 0.57 }, 500, 357), true);
  assert.equal(recognizer.end(4, { x: 0.42, y: 0.57 }, 600), true);
  assert.equal(actions[0].kind, "cheek_stroke");
});

test("does not gate new completed contacts on an unresolved semantic completion", async () => {
  const actions = [];
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const recognizer = createGestureRecognizer((action) => {
    actions.push(action);
    return pending;
  });
  recognizer.setEnabled(true);
  for (let index = 0; index < 4; index++) {
    assert.equal(recognizer.begin(1, { x: 0.39, y: 0.57 }, index * 100, 357), true);
    assert.equal(recognizer.end(1, { x: 0.39, y: 0.57 }, index * 100 + 20), true);
  }
  assert.equal(actions.length, 4);
  finish();
  await pending;
});
