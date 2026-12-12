import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import { useUnistyles } from "react-native-unistyles";
import { profileGlassPalette } from "./profile-glass-palette";
import { useIndicatorMotion } from "@/components/indicator-motion";

const sheet = `
.neko-panel-current {
  position:absolute; left:-32px; right:-32px; bottom:0; overflow:hidden;
  pointer-events:none; mask-image:linear-gradient(transparent,#000 110px);
}
.neko-panel-current .current-fold {
  position:absolute; inset:-15%; pointer-events:none;
  background:radial-gradient(ellipse at 77% 40%,transparent 25%,color-mix(in srgb,var(--avatar-flow-accent) 12%,transparent) 36%,color-mix(in srgb,var(--avatar-flow-accent) 14%,transparent) 38%,color-mix(in srgb,var(--avatar-flow-accent) 11%,transparent) 42%,transparent 53%),
    radial-gradient(ellipse at 36% 77%,color-mix(in srgb,var(--avatar-flow-accent) 7%,transparent),transparent 58%);
  filter:blur(15px);
}
.neko-panel-current .current-eddy {
  background:radial-gradient(ellipse at 90% 64%,transparent 31%,color-mix(in srgb,var(--avatar-flow-accent) 7%,transparent) 40%,color-mix(in srgb,var(--avatar-flow-accent) 10%,transparent) 43%,transparent 56%);
  filter:blur(3px);
}
.neko-panel-current .current-scrim {
  position:absolute; inset:0; pointer-events:none;
  background:linear-gradient(90deg,color-mix(in srgb,var(--avatar-flow-surface) 78%,transparent),color-mix(in srgb,var(--avatar-flow-surface) 51%,transparent) 65%,color-mix(in srgb,var(--avatar-flow-surface) 32%,transparent)),
    linear-gradient(180deg,transparent 55%,color-mix(in srgb,var(--avatar-flow-surface) 44%,transparent));
}

.neko-panel-current[data-current-tone] {
  left:0;right:0;top:0;bottom:0;mask-image:none;border-radius:inherit;box-shadow:inset 0 1px color-mix(in srgb,var(--avatar-flow-reflection) 24%,transparent);
}
.neko-panel-current .current-contours {
  position:absolute; inset:0; width:100%; height:100%; pointer-events:none; overflow:hidden;
}
.neko-panel-current .current-contours[data-liquid-contour="memory"] {
  transform:scaleX(-1);
}
.neko-panel-current[data-current-tone] .current-lobe {
  position:static; background:none; filter:blur(3.6px);
  stroke-linejoin:round; paint-order:stroke fill;
}
.neko-panel-current[data-current-tone] .current-scrim {
  background:linear-gradient(90deg,color-mix(in srgb,var(--avatar-flow-surface) 49%,transparent),color-mix(in srgb,var(--avatar-flow-surface) 35%,transparent) 62%,color-mix(in srgb,var(--avatar-flow-surface) 25%,transparent));
}

.neko-panel-current .current-grain {
  position:absolute;inset:0;pointer-events:none;opacity:.055;mix-blend-mode:soft-light;
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='128' height='128'%3E%3Cfilter id='grain'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.82' numOctaves='3' stitchTiles='stitch'/%3E%3CfeColorMatrix type='saturate' values='0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23grain)'/%3E%3C/svg%3E");
  background-size:128px 128px;
}
[data-testid="lead-profile-shortcuts"] [role="button"]:focus-visible {
  outline:none;
}
[data-testid="lead-profile-shortcuts"] [role="button"]:focus-visible > .neko-panel-current {
  outline:2px solid var(--avatar-flow-focus); outline-offset:-2px;
}
@media(prefers-reduced-motion:reduce) {
  .neko-panel-current .current-fold {transform:none!important}
}
`;
const frames = [
  [
    { transform: "translate3d(-5px,8px,0) rotate(-4deg) scale(1.02)" },
    { transform: "translate3d(9px,-7px,0) rotate(4deg) scale(1.06)" },
  ],
  [
    { transform: "translate3d(7px,-6px,0) rotate(5deg)" },
    { transform: "translate3d(-8px,8px,0) rotate(-3deg)" },
  ],
];
// Matching cubic topology lets the contour bend and split without swapping a frame.
const liquidPaths = [
  [
    "M-40 -20 C56 -32 158 -19 216 -1 C253 16 224 28 162 33 C92 44 112 65 186 75 C241 83 253 109 215 121 C143 140 20 133 -41 122 C-62 93 -67 8 -40 -20 Z",
    "M-40 -22 C65 -33 156 -15 177 -3 C208 8 201 21 159 31 C107 44 107 62 152 74 C187 87 207 106 171 122 C129 142 24 131 -42 124 C-64 90 -65 10 -40 -22 Z",
    "M-42 -18 C43 -23 104 -13 145 -2 C166 8 151 34 107 38 C67 44 54 53 86 69 C121 84 148 106 125 120 C90 138 15 132 -43 120 C-67 86 -69 10 -42 -18 Z",
    "M-41 -20 C48 -34 102 -17 164 -4 C197 4 198 24 165 34 C123 44 97 57 135 73 C178 90 181 110 145 120 C96 139 10 131 -43 124 C-68 86 -67 10 -41 -20 Z",
    "M-40 -20 C52 -31 142 -13 211 -2 C248 12 217 33 171 36 C111 42 123 65 170 75 C218 84 259 110 213 122 C153 138 13 132 -43 122 C-67 89 -69 11 -40 -20 Z",
  ],
  [
    "M277 14 C295 0 327 1 349 17 C367 29 358 43 330 52 C308 57 296 66 313 74 C327 81 345 85 354 98 C342 114 306 114 280 102 C266 91 261 41 277 14 Z",
    "M211 12 C239 -3 291 -6 327 7 C359 20 356 38 327 49 C292 67 251 38 229 63 C210 80 241 84 278 87 C311 91 316 111 284 119 C244 124 213 105 207 88 C192 64 184 36 211 12 Z",
    "M207 1 C239 -12 310 -6 342 11 C362 23 343 39 315 43 C282 50 232 43 224 62 C218 76 254 84 284 86 C313 88 322 103 294 113 C262 127 224 112 204 95 C174 65 172 19 207 1 Z",
    "M232 9 C254 -4 310 -8 340 9 C363 22 359 40 326 50 C294 57 263 51 250 68 C237 82 267 84 303 93 C338 100 325 118 290 120 C254 118 232 100 222 82 C210 57 207 29 232 9 Z",
    "M257 10 C283 -2 316 0 344 12 C371 30 356 48 329 53 C308 60 283 63 302 77 C317 86 342 94 354 103 C343 118 305 117 274 107 C258 97 245 40 257 10 Z",
  ],
];
const contourTimes = [0, 0.19, 0.43, 0.64, 0.86, 1];
const contourOpacity = [
  [0.92, 0.96, 0.88, 0.9, 0.98, 0.92],
  [0.11, 0.49, 0.91, 0.73, 0.21, 0.11],
];
const glassFrames: Keyframe[][] = liquidPaths.map((paths, i) =>
  contourTimes.map((offset, at) => ({
    offset,
    d: 'path("' + paths[at % paths.length] + '")',
    opacity: contourOpacity[i][at],
    transform: "translateX(" + (i ? [4, -2, -6, 1, 6, 4][at] : [0, 3, -5, -2, 2, 0][at]) + "px)",
    easing: "ease-in-out",
  })),
);
export function ProfilePanelCurrent({ top, tone }: { top: number; tone?: "identity" | "memory" }) {
  const motion = useIndicatorMotion();
  const {
    theme: { colors },
  } = useUnistyles();
  const palette = useMemo(
    () => (tone ? profileGlassPalette(colors, tone) : null),
    [
      colors,
      colors.surfaceWorkspace,
      colors.foreground,
      colors.foregroundMuted,
      colors.accent,
      tone,
    ],
  );
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const fillKey = "glass-fill-" + id;
  const rimKey = "glass-rim-" + id;
  const fill = "url(#" + fillKey + ")";
  const rim = "url(#" + rimKey + ")";
  const root = useRef<HTMLDivElement>(null);
  const animations = useRef<Animation[]>([]);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const node = root.current;
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) =>
      setVisible(Boolean(entry?.isIntersecting)),
    );
    observer.observe(node);
    animations.current = [...node.querySelectorAll<Element>(".current-fold")].map((fold, i) => {
      const animation = fold.animate((tone ? glassFrames : frames)[i], {
        duration: tone ? (tone === "identity" ? 13800 : 15600) : i ? 34000 : 26000,
        iterations: Infinity,
        direction: tone ? "normal" : "alternate",
        easing: tone ? "linear" : "ease-in-out",
      });
      animation.pause();
      if (tone) animation.currentTime = tone === "identity" ? 1600 : 4700;
      return animation;
    });
    return () => {
      observer.disconnect();
      animations.current.forEach((a) => a.cancel());
    };
  }, [tone]);
  useEffect(() => {
    for (const animation of animations.current) {
      if (motion === "moving" && visible) animation.play();
      else {
        animation.pause();
        if (motion === "resting") animation.currentTime = 0;
      }
    }
  }, [motion, visible]);
  let motionState = "held";
  if (motion === "moving" && visible) motionState = "moving";
  if (motion === "resting") motionState = "resting";
  const placement = useMemo(
    (): CSSProperties =>
      ({
        top,
        "--avatar-flow-accent": colors.accent,
        "--avatar-flow-focus": colors.foreground,
        "--avatar-flow-surface": palette?.fill ?? colors.surfaceWorkspace,
        "--avatar-flow-reflection": palette?.reflection ?? colors.accent,
        "--avatar-flow-depth": "color-mix(in srgb,var(--avatar-flow-surface) 58%,#000)",
      }) as CSSProperties,
    [top, palette, colors.accent, colors.foreground, colors.surfaceWorkspace],
  );
  return (
    <div
      ref={root}
      aria-hidden="true"
      className="neko-panel-current"
      data-panel-motion={motionState}
      data-current-tone={tone}
      style={placement}
    >
      <style>{sheet}</style>
      {tone ? (
        <svg
          className="current-contours"
          viewBox="0 0 320 104"
          preserveAspectRatio="none"
          data-liquid-contour={tone}
          aria-hidden="true"
          focusable="false"
        >
          <defs>
            <linearGradient id={fillKey} x1="18%" x2="88%" y1="6%" y2="93%">
              <stop offset="0" stopColor="var(--avatar-flow-reflection)" stopOpacity=".28" />
              <stop offset=".35" stopColor="var(--avatar-flow-reflection)" stopOpacity=".18" />
              <stop offset=".72" stopColor="var(--avatar-flow-depth)" stopOpacity=".64" />
              <stop offset="1" stopColor="var(--avatar-flow-depth)" stopOpacity=".46" />
            </linearGradient>
            <linearGradient id={rimKey} x1="15%" x2="91%" y1="7%" y2="100%">
              <stop offset="0" stopColor="var(--avatar-flow-reflection)" stopOpacity=".6" />
              <stop offset=".34" stopColor="var(--avatar-flow-reflection)" stopOpacity=".61" />
              <stop offset=".58" stopColor="var(--avatar-flow-depth)" stopOpacity=".55" />
              <stop offset=".79" stopColor="var(--avatar-flow-reflection)" stopOpacity=".55" />
              <stop offset="1" stopColor="var(--avatar-flow-reflection)" stopOpacity=".27" />
            </linearGradient>
          </defs>
          <path
            className="current-fold current-lobe"
            d={liquidPaths[0][0]}
            fill={fill}
            stroke={rim}
            strokeWidth="9"
          />
          <path
            className="current-fold current-lobe"
            d={liquidPaths[1][0]}
            fill={fill}
            stroke={rim}
            strokeWidth="7"
            opacity=".11"
          />
        </svg>
      ) : (
        <>
          <div className="current-fold" />
          <div className="current-fold current-eddy" />
        </>
      )}
      <div className="current-scrim" />
      {tone && <div className="current-grain" />}
    </div>
  );
}
