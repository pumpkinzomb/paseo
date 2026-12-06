import React from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ComposerInputPresentation } from "./presentation";

vi.mock("@/components/ui/button", () => ({ Button: () => null }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

it("shows attachments added to fullscreen without replacing the editor", () => {
  vi.stubGlobal("React", React);
  const container = document.createElement("div");
  container.style.cssText = "display:flex; flex-direction:column; width:390px; height:600px";
  document.body.appendChild(container);
  const root = createRoot(container);
  function render(fullscreen: boolean, names: string[]) {
    flushSync(() => {
      root.render(
        <ComposerInputPresentation
          fullscreen={fullscreen}
          controlSizing="pointer"
          sendIconSize={16}
          surface={<textarea defaultValue="Draft" />}
          toolbar={null}
          send={null}
          error={null}
          onExit={() => {}}
          inputWrapperRef={null}
          inputWrapperStyle={undefined}
          inputPointerEvents="auto"
          attachmentSlot={
            names.length > 0 ? <div data-testid="attachments">{names.join(", ")}</div> : null
          }
          showFullscreenButton={false}
          onEnter={() => {}}
          overlay={null}
        />,
      );
    });
  }

  try {
    render(false, ["before.png"]);
    const editor = container.querySelector("textarea");
    expect(editor).not.toBeNull();
    render(true, ["before.png", "pasted.png", "dropped.png"]);
    const tray = container.querySelector<HTMLElement>(
      '[data-testid="composer-fullscreen"] [data-testid="attachments"]',
    );
    expect(tray?.textContent).toBe("before.png, pasted.png, dropped.png");
    expect(tray?.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(container.querySelector("textarea")).toBe(editor);
    render(false, ["before.png", "pasted.png", "dropped.png"]);
    expect(container.querySelector('[data-testid="attachments"]')?.textContent).toContain(
      "dropped.png",
    );
  } finally {
    root.unmount();
    container.remove();
    vi.unstubAllGlobals();
  }
});
