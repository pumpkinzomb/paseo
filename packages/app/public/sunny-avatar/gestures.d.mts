import type { AvatarAction } from "@getpaseo/protocol/avatar-gesture";
interface Point {
  x: number;
  y: number;
}
export interface ContactSample extends Point {
  region: AvatarAction["region"];
  kind: AvatarAction["kind"];
  distance: number;
  count: number;
  durationMs: number;
}
export function portraitPoint(
  clientX: number,
  clientY: number,
  rect: Pick<DOMRect, "width" | "height" | "left" | "top">,
): Point | null;
export function gestureRegion(point: Point | null): AvatarAction["region"] | null;
export function keyboardGesture(key: string): AvatarAction | null;
export function createGestureRecognizer(
  complete: (gesture: AvatarAction, fromContact: boolean) => void,
  contact?: (region: AvatarAction["region"] | null) => void,
  rejected?: () => void,
  progress?: (sample: ContactSample | null) => void,
): {
  setEnabled(enabled: boolean): void;
  begin(pointerId: number, point: Point | null, now: number, portraitSize?: number): boolean;
  move(pointerId: number, point: Point | null, now?: number): void;
  end(pointerId: number, point: Point | null, now: number): boolean;
  key(key: string): boolean;
  cancel(pointerId?: number): void;
};
export function contactStrength(elapsed: number): number;
export function gestureFeedback(
  gesture: AvatarAction | null,
  elapsed: number,
  reduced?: boolean,
  held?: boolean,
): { sway: number; cheek: number; shoulder: number; side: number; blink: number; tilt: number };
export function applyGestureSample<T extends Point>(
  point: T,
  x: number,
  y: number,
  feedback: ReturnType<typeof gestureFeedback>,
): T;
