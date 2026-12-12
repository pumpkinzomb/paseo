import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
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
.neko-panel-current[data-current-tone] .current-fold {
  inset:-62% -39%;
  background:radial-gradient(ellipse 49% 61% at 25% 52%,
    color-mix(in srgb,var(--avatar-flow-surface) 67%,#000) 27%,
    color-mix(in srgb,var(--avatar-flow-surface) 83%,#000) 41%,
    color-mix(in srgb,var(--avatar-flow-reflection) 46%,transparent) 51%,
    color-mix(in srgb,var(--avatar-flow-reflection) 19%,transparent) 58%,transparent 70%);
  filter:blur(5px);
}
.neko-panel-current[data-current-tone] .current-eddy {
  background:radial-gradient(ellipse 69% 60% at 61% 54%,
    color-mix(in srgb,var(--avatar-flow-reflection) 40%,transparent) 20%,color-mix(in srgb,var(--avatar-flow-reflection) 25%,transparent) 46%,transparent 72%);
  filter:blur(8px);
}
.neko-panel-current[data-current-tone="memory"] .current-fold:not(.current-eddy) {
  background:radial-gradient(ellipse 54% 63% at 82% 40%,
    color-mix(in srgb,var(--avatar-flow-reflection) 48%,transparent) 27%,
    color-mix(in srgb,var(--avatar-flow-reflection) 42%,transparent) 43%,
    color-mix(in srgb,var(--avatar-flow-reflection) 25%,transparent) 54%,transparent 63%);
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
// The tight edge fades into a broad body at maximum expansion; they share one phase.
const tightGlass = "translate3d(-4%, 2%, 0) rotate(-5deg) scale(0.79, 1.13)";
const looseGlass = "translate3d(1%, 0%, 0) rotate(2deg) scale(1.14, 0.96)";
const glassFrames: Keyframe[][] = [
  [
    { offset: 0, transform: tightGlass, opacity: 0.92, easing: "ease-out" },
    {
      offset: 0.18,
      transform: "translate3d(0%, -2%, 0) rotate(-4deg) scale(0.87, 1.18)",
      opacity: 1,
      easing: "ease-in-out",
    },
    {
      offset: 0.44,
      transform: "translate3d(7%, 1%, 0) rotate(5deg) scale(1.37, 0.78)",
      opacity: 0.18,
      easing: "ease-in-out",
    },
    {
      offset: 0.63,
      transform: "translate3d(3%, 2%, 0) rotate(2deg) scale(1.2, 0.92)",
      opacity: 0.34,
      easing: "ease-in-out",
    },
    {
      offset: 0.86,
      transform: "translate3d(-5%, 1%, 0) rotate(-7deg) scale(0.74, 1.11)",
      opacity: 0.86,
      easing: "ease-in-out",
    },
    { offset: 1, transform: tightGlass, opacity: 0.92 },
  ],
  [
    { offset: 0, transform: looseGlass, opacity: 0.32, easing: "ease-in-out" },
    {
      offset: 0.18,
      transform: "translate3d(-1%, 1%, 0) rotate(4deg) scale(1.04, 0.96)",
      opacity: 0.24,
      easing: "ease-in-out",
    },
    {
      offset: 0.44,
      transform: "translate3d(4%, 0%, 0) rotate(-2deg) scale(1.42, 0.81)",
      opacity: 1,
      easing: "ease-in-out",
    },
    {
      offset: 0.63,
      transform: "translate3d(5%, -1%, 0) rotate(-5deg) scale(1.35, 0.86)",
      opacity: 0.8,
      easing: "ease-in-out",
    },
    {
      offset: 0.86,
      transform: "translate3d(0%, -2%, 0) rotate(0deg) scale(1.08, 0.95)",
      opacity: 0.41,
      easing: "ease-in-out",
    },
    { offset: 1, transform: looseGlass, opacity: 0.32 },
  ],
];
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
    animations.current = [...node.querySelectorAll<HTMLElement>(".current-fold")].map((fold, i) => {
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
      <div className="current-fold" />
      <div className="current-fold current-eddy" />
      <div className="current-scrim" />
      {tone && <div className="current-grain" />}
    </div>
  );
}
