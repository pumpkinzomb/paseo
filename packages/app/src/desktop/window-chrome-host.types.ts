import type {
  DesktopWindowChromeMode,
  DesktopWindowChromeUpdate as BridgeUpdate,
} from "@/desktop/host";

export interface DesktopWindowChromeSnapshot {
  mode: DesktopWindowChromeMode | null;
  isFullscreen: boolean;
  isMaximized: boolean;
}

export interface DesktopWindowChromeUpdate extends BridgeUpdate {
  appearance?: "light" | "dark" | "system";
}

export interface DesktopWindowChromeHost {
  getSnapshot(): DesktopWindowChromeSnapshot;
  subscribe(listener: () => void): () => void;
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  setFullscreen(fullscreen: boolean): Promise<void>;
  updateChrome(update: DesktopWindowChromeUpdate): Promise<void>;
}
