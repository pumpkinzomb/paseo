interface ReadyToShowWindow {
  once(event: "ready-to-show" | "closed", listener: () => void): unknown;
  webContents: {
    once(event: "did-finish-load", listener: () => void): unknown;
  };
  show(): void;
  isDestroyed(): boolean;
}

export function showWindowWhenReady(
  win: ReadyToShowWindow,
  options: { showOnLoad: boolean; fallbackDelayMs?: number },
): void {
  let shown = false;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  const cancelFallback = () => clearTimeout(fallback);
  const show = () => {
    cancelFallback();
    if (shown || win.isDestroyed()) return;
    shown = true;
    win.show();
  };

  win.once("ready-to-show", show);
  // On Linux a hidden window can wait for compositor frames until it is shown.
  // Loading the document is sufficient to reveal it without depending on a frame.
  if (options.showOnLoad) {
    win.webContents.once("did-finish-load", show);
  } else if (options.fallbackDelayMs !== undefined) {
    win.once("closed", cancelFallback);
    win.webContents.once("did-finish-load", () => {
      if (!shown && !win.isDestroyed()) {
        fallback = setTimeout(show, options.fallbackDelayMs);
      }
    });
  }
}
