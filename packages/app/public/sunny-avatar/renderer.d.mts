import type { AvatarAction } from "@getpaseo/protocol/avatar-gesture";
import type { ContactSample } from "./gestures.mjs";
export interface AvatarController {
  mapPoint(point: { x: number; y: number }): { x: number; y: number };
  setState(state: "idle" | "listening" | "thinking" | "speaking"): void;
  setSpeaking(value: boolean): void;
  clearExpression(): void;
  setExpression(name: string, options?: { strength?: number; duration?: number }): void;
  setContact(region: AvatarAction["region"] | null): void;
  updateContact(sample: ContactSample | null): void;
  reactToGesture(gesture: AvatarAction, fromContact?: boolean): void;
  setActive(active: boolean): void;
  stopDemo(): void;
  dispose(): void;
}
export function mountAvatar(
  canvas: HTMLCanvasElement,
  options?: {
    portraitMode?: boolean;
    imageUrl?: string | URL;
    textures?: readonly { kind: string; file: string; url?: string }[];
    onStatus?: (message: string) => void;
    onActivityChange?: (active: boolean) => void;
    onVisibilityChange?: (visible: boolean) => void;
    demoExpressions?: boolean;
  },
): Promise<AvatarController>;
