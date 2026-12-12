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
  background:radial-gradient(ellipse 54% 82% at 11% 51%,
    color-mix(in srgb,var(--avatar-flow-surface) 67%,#000) 27%,
    color-mix(in srgb,var(--avatar-flow-surface) 83%,#000) 41%,
    color-mix(in srgb,var(--avatar-flow-reflection) 39%,transparent) 51%,
    color-mix(in srgb,var(--avatar-flow-reflection) 19%,transparent) 58%,transparent 70%);
  filter:blur(5px);
}
.neko-panel-current[data-current-tone] .current-eddy {
  background:radial-gradient(ellipse 48% 62% at 76% 62%,
    color-mix(in srgb,var(--avatar-flow-reflection) 23%,transparent),transparent 70%);
  filter:blur(8px);
}
.neko-panel-current[data-current-tone="memory"] .current-fold {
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
const glassFrames = [
  [
    { transform: "translate3d(-8%, -3%, 0) rotate(-9deg) scale(0.95, 1.08)", filter: "blur(5px)" },
    { transform: "translate3d(5%, 1%, 0) rotate(1deg) scale(1.18, 0.94)", filter: "blur(5.7px)" },
    { transform: "translate3d(17%, 4%, 0) rotate(9deg) scale(1.04, 1.02)", filter: "blur(5px)" },
  ],
  [
    { transform: "translate3d(7%, 4%, 0) rotate(4deg)" },
    { transform: "translate3d(-8%, -4%, 0) rotate(-6deg)" },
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
        duration: tone ? (i ? 12800 : 8900) : i ? 34000 : 26000,
        iterations: Infinity,
        direction: "alternate",
        easing: "ease-in-out",
      });
      animation.pause();
      if (tone) animation.currentTime = (tone === "identity" ? 2100 : 5100) + i * 1700;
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
