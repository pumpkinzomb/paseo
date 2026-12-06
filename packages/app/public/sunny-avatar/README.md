# Sunny portrait study

From this isolated task checkout with a checked `.lab-config.json`:

```
node scripts/isolated-lab.mjs check
node scripts/sunny-avatar-preview.mjs
node --test packages/app/public/sunny-avatar/model.test.mjs packages/app/public/sunny-avatar/textures.test.mjs
```

Open the printed loopback URL in Paseo Browser. Default is an avatar-only neutral
view. Move that ordinary tab into Explorer or beside your work. Nothing installs
a plugin or enables avatars in other workspaces. The server uses the lab's Metro
port and fails if occupied. Stop only its printed PID when review ends. It never
starts a daemon, Metro or Electron, or copies credentials.

`?demo=expressions` explicitly cycles simulated expressions with neutral rests.
`?debug=1` exposes labeled expression, estimated speech and density controls.
Manual commands stop the demo and retain continuous pose/velocity at interruptions:

```js
window.sunnyAvatar.setExpression("eyes-smile", { strength: 1, duration: 5 });
window.sunnyAvatar.setSpeaking(true); // estimated articulation; false relaxes it
window.sunnyAvatar.stopDemo(); // stops future demo commands without snapping the pose
```

`wink` and explicit `blink` are short eyelid actions: 100 ms closing, 40 ms closed,
160 ms reopening. They ignore the expression hold duration. Wink changes only the
left eyelid and preserves the underlying expression; a new expression cancels it
through a 120 ms reopening. Demo does not request winks. Ordinary idle blinks are
bilateral. The lid reveals the real closed-eye texture with a local downward sweep,
leaving iris scale and eyebrow geometry unchanged; it is not a full facial-muscle rig.

Presets: `neutral`, `soft-smile`, `smile`, `bright-smile`, `amused`, `laugh`,
`eyes-smile`, `surprise`, `concerned`, `sad`, `mild-angry`, `pout`, `shy`, `wink`,
`blink`. Strength clamps to 0–1, duration to 0.3–30 seconds. These are interpreted
avatar expressions, not a reconstruction of every human expression.

## Texture registration

[expression-assets.json](expression-assets.json) records the eight chosen generated
variants, their hashes, prompt summaries and reference attribution. The approved
neutral remains byte-for-byte unchanged. External photos and the user's ELLE warm
smile attachment informed anatomy; they are not distributed or loaded at runtime.
The styling remains the green avatar; references include general Haerin expressions.

The renderer samples local 1254 × 1254 textures once at mount. A connected face-interior
support carries cheeks, nasolabial folds, mouth corners and chin together, feathering
only near its outer boundary. Registered mouth and eye/brow samplers overwrite that
support so differently placed lips and eyes do not raw-dissolve over each other. Lip contours morph before blending,
so two differently placed lip seams do not dissolve over each other. A new mouth
opening uses the generated mouth interior; it does not paint a black cavity over
the neutral lip seam. Separate eye weights support winks. Closed lashlines keep
their naturally lower position. The broad warm smile uses its corresponding eyes
and cheeks together. Pose warps defer to registered texture regions to avoid
warping the same expression twice. The visible canvas paints ASCII glyphs only. Default uses a stable `@` glyph:
RGB carries luminance once. Brightness-selected sparse characters would encode it
again and exaggerate dark upper lips and bright teeth. Explicit Retro keeps that
stylized ramp; it is not the default portrait. A measured near-black matte floor
omits luminance at or below 8; the RGB palette and brighter hair highlights remain unchanged.

This remains 2.5D image animation, not full 3D or phoneme lip sync. Reference-guided
dental shapes are approximate; tiny glyphs cannot preserve exact tooth edges or
reproduce the reference photograph perfectly. There is no automatic emotion or
conversation matching and no live voice adapter. User microphone capture volume
must never drive assistant lips. A future voice adapter must validate the selected
server, workspace and agent before using assistant playback information.

## Lifecycle and checks

`mountAvatar` returns expression/speech commands, `setState`, `setDensity`,
`setActive`, `stopDemo` and `dispose`. A future retained panel host must call
`setActive(false)` when inactive/collapsed and `dispose()` on unmount. Visibility,
intersection and reduced motion also suspend continuous frames. Demo time freezes
with rendering; it creates no background timers. Reduced motion is a neutral still.
Unavailable texture regions retain neutral sampling and show an explicit message.

The portrait receives the glyph budget, not its black letterboxing: at most
40,000 cells, proportional grid limits of 240 per axis, DPR at most 2, target 20 fps.
No React cell elements or per-frame state updates are involved.

Evaluate the exported function in `scripts/sunny-avatar.browser-check.mjs` in the
owned preview tab, once at the default URL and once at `?debug=1`. The checks mutate
only that page. Actual OS background throttling and native platforms are unverified;
the visibility gate has a unit test. This standalone browser prototype is outside
the native app import graph; no app/daemon build or deployment is implied.

## Intentional touch responses

The app and local preview share the recognizer and glyph renderer. The preview is
local simulation only and never submits a provider action. Supported contact zones
are the crown/forehead, left/right cheeks, and the two exposed shoulders; matte,
letterboxing, eyes, mouth, clothing and straps are not input targets.

- Contact responds before release. Path samples gently follow the hand; a completed
  pat/poke differs from a slow stroke. Continued motion refreshes the response,
  while a stationary hold relaxes instead of freezing a closed-eye pose.
- Each region chooses among four small registered-texture blends (relaxed,
  bashful, curious, playful/soft-pout or attentive as appropriate), excluding its
  previous choice. History is per canvas, not shared across agents. Existing
  expression textures suffice: this change adds no generated assets or wire enums.
- Explicit conversation/manual expressions take priority. Local contact reactions
  do not assert an emotion, start speech, or replace provider expression state.
- Release smoothly decays; leaving the hit region, cancellation, blur, hiding and
  deactivation cancel contact. Reduced motion retains nonverbal input but draws no
  contact animation. The canvas owns its 2D drag (`touch-action: none`), so vertical
  caresses are not converted to browser scrolling; surrounding UI remains scrollable.
- Only completed gestures use the existing authenticated, view-scoped host route.
  Movement samples never enter prompts, the stream or the RPC schema. Duration is
  capped at 5,000 ms and repetitions at eight for bounded telemetry. Stationary
  shoulder contact has a local visual response, but only a shoulder stroke is sent
  to the host; it is never mislabeled as another gesture. Keyboard equivalents
  remain H/P/C/A/D/J/K, Enter and Space.

Completed quick pats/pokes retain a small afterglow after release, so a brief tap
still has a readable reaction. Cancelled contact does not trigger that follow-through.
Slow strokes and sustained holds soften the selected micro-expression instead of
using the same surprised face as a quick poke. Tiny stationary finger jitter does
not accumulate into a false stroke, and keyboard actions do not double-submit while
a pointer gesture is held.
