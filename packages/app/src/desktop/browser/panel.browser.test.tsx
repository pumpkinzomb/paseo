import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { browserPanelRegistration } from "./panel";

const state = vi.hoisted(() => ({ workspace: true, pane: false }));

vi.mock("@/panels/pane-context", () => ({
  usePaneContext: () => ({
    serverId: "local",
    workspaceId: "room",
    target: { kind: "browser", browserId: "browser" },
  }),
  usePaneFocus: () => ({
    isWorkspaceFocused: state.workspace,
    isInteractive: state.workspace && state.pane,
  }),
}));
vi.mock("@/stores/session-store-hooks", () => ({
  useWorkspaceDirectory: () => "/fixture",
}));
vi.mock("@/desktop/browser/pane", async () => {
  const { useRetainedPanelActive } = await import("@/components/retained-panel");
  return {
    BrowserPane: () => <div data-presented={String(useRetainedPanelActive())} />,
  };
});

it("parks a retained browser on workspace switch without requiring browser keyboard focus", async () => {
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  const Panel = browserPanelRegistration.component;
  const render = async (tabSelected: boolean, workspaceVisible: boolean) => {
    state.workspace = workspaceVisible;
    await act(() =>
      root.render(
        <RetainedPanelActivity active={tabSelected}>
          <Panel />
        </RetainedPanelActivity>,
      ),
    );
    return node.querySelector("[data-presented]")?.getAttribute("data-presented");
  };
  try {
    expect(await render(true, true)).toBe("true");
    expect(await render(true, false)).toBe("false");
    expect(await render(false, true)).toBe("false");
    expect(await render(true, true)).toBe("true");
  } finally {
    await act(() => root.unmount());
    node.remove();
  }
});
