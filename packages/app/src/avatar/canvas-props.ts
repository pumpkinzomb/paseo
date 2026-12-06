import type { ReactNode } from "react";
import type { AvatarPhase, AvatarScope } from "./model";
export interface AvatarCanvasProps {
  scope: AvatarScope;
  settingsControl?: ReactNode;
  phase: AvatarPhase;
  expressionsSupported: boolean;
  presenceSupported?: boolean;
}
