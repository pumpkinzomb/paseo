import { useCallback, useRef, useState, type PointerEvent } from "react";
import { mirrorPoint, selectionRect } from "./mirror-input";

const container = { position: "relative", width: "100%", height: "100%" } as const;
const picture = {
  objectFit: "contain",
  width: "100%",
  height: "100%",
  cursor: "crosshair",
  touchAction: "none",
} as const;
const overlay = {
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
  pointerEvents: "none",
} as const;
interface Point {
  x: number;
  y: number;
}
export function MirrorCrop({
  image,
  alt,
  onCrop,
  color,
}: {
  image: string;
  alt: string;
  color: string;
  onCrop: (dataUrl: string, rect: NonNullable<ReturnType<typeof selectionRect>>) => void;
}) {
  const origin = useRef<Point | null>(null);
  const [rect, setRect] = useState<ReturnType<typeof selectionRect>>(null);
  const point = useCallback((e: PointerEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    return mirrorPoint(
      img.getBoundingClientRect(),
      img.naturalWidth,
      img.naturalHeight,
      e.clientX,
      e.clientY,
    );
  }, []);
  const move = useCallback(
    (e: PointerEvent<HTMLImageElement>) => {
      const img = e.currentTarget;
      const p = point(e);
      return origin.current && p
        ? selectionRect(origin.current, p, img.naturalWidth, img.naturalHeight)
        : null;
    },
    [point],
  );
  const release = useCallback(() => {
    origin.current = null;
    setRect(null);
  }, []);
  const finish = useCallback(
    (e: PointerEvent<HTMLImageElement>) => {
      const region = move(e);
      release();
      if (!region || !e.nativeEvent.isTrusted) return;
      const { x, y, width, height } = region;
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(e.currentTarget, x, y, width, height, 0, 0, width, height);
      onCrop(canvas.toDataURL("image/png"), region);
    },
    [move, release, onCrop],
  );
  const img = useRef<HTMLImageElement>(null);
  const handleDown = useCallback(
    (e: PointerEvent<HTMLImageElement>) => {
      if (e.button !== 0 || !e.isPrimary) return;
      origin.current = point(e);
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [point],
  );
  const handleMove = useCallback(
    (e: PointerEvent<HTMLImageElement>) => {
      if (origin.current) setRect(move(e));
    },
    [move],
  );
  const el = img.current;
  return (
    <div style={container}>
      <img
        ref={img}
        draggable={false}
        src={image}
        alt={alt}
        style={picture}
        onPointerDown={handleDown}
        onPointerMove={handleMove}
        onPointerCancel={release}
        onPointerUp={finish}
      />
      {rect && el && (
        <svg viewBox={`0 0 ${el.naturalWidth} ${el.naturalHeight}`} style={overlay}>
          <rect
            {...rect}
            stroke={color}
            fill={color}
            fillOpacity=".14"
            strokeWidth="2"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      )}
    </div>
  );
}
