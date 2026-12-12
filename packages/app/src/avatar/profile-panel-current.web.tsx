import { useEffect, useMemo, useRef, useState } from "react";
import { useIndicatorMotion } from "@/components/indicator-motion";

const sheet = `
.neko-panel-current {
  position:absolute; left:-32px; right:-32px; bottom:0; overflow:hidden;
  pointer-events:none; mask-image:linear-gradient(transparent,#000 110px);
}
.neko-panel-current .current-fold {
  position:absolute; inset:-15%; pointer-events:none;
  background:radial-gradient(ellipse at 77% 40%,transparent 25%,#3d51494d 36%,#8b9e8f38 38%,#354a4159 42%,transparent 53%),
    radial-gradient(ellipse at 36% 77%,#5b526c35,transparent 58%);
  filter:blur(15px);
}
.neko-panel-current .current-eddy {
  background:radial-gradient(ellipse at 90% 64%,transparent 31%,#78908325 40%,#344e4355 43%,transparent 56%);
  filter:blur(3px);
}
.neko-panel-current .current-scrim {
  position:absolute; inset:0; pointer-events:none;
  background:linear-gradient(90deg,#050708c7,#05070882 65%,#05070852),
    linear-gradient(180deg,transparent 55%,#05070870);
}
[data-testid="lead-profile-shortcuts"] [role="button"]:hover {background:#ffffff09}
[data-testid="lead-profile-shortcuts"] [role="button"]:focus-visible {
  outline:2px solid #c4d4ca; outline-offset:2px;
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
export function ProfilePanelCurrent({ top }: { top: number }) {
  const motion = useIndicatorMotion();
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
      const animation = fold.animate(frames[i], {
        duration: i ? 34000 : 26000,
        iterations: Infinity,
        direction: "alternate",
        easing: "ease-in-out",
      });
      animation.pause();
      return animation;
    });
    return () => {
      observer.disconnect();
      animations.current.forEach((a) => a.cancel());
    };
  }, []);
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
  const placement = useMemo(() => ({ top }), [top]);
  return (
    <div
      ref={root}
      aria-hidden="true"
      className="neko-panel-current"
      data-panel-motion={motionState}
      style={placement}
    >
      <style>{sheet}</style>
      <div className="current-fold" />
      <div className="current-fold current-eddy" />
      <div className="current-scrim" />
    </div>
  );
}
