import { useBrowserStore } from "./store";
import { createBrowserRecord } from "./store/state";
import { renderHook } from "@testing-library/react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { browserPanelRegistration } from "./panel";

const state = vi.hoisted(() => ({ workspace: true, pane: false }));

vi.mock("@/panels/pane-context", () => ({
  usePaneContext: () => ({
    workspace: { serverId: "local", workspaceId: "room", key: "local:room" },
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

it("keeps the browser icon stable when the tab rail republishes the same tab", () => {
  const { result, rerender, unmount } = renderHook(() =>
    browserPanelRegistration.useDescriptor(
      { kind: "browser", browserId: "fixture" },
      { serverId: "local", workspaceId: "room", tabId: "tab" },
    ),
  );
  try {
    const first = result.current.icon;
    rerender();
    expect(result.current.icon).toBe(first);
  } finally {
    unmount();
  }
});

it("shows extracted text without interpreting markup or mounting the live pane", async () => {
  const original = useBrowserStore.getState().browsersById;
  const browser = {
    ...createBrowserRecord({ browserId: "browser", initialUrl: "https://example.org/", now: 1 }),
    reading: { id: "read", text: "<button>원문</button>", truncated: true },
  };
  const node = document.createElement("div");
  const root = createRoot(node);
  const Panel = browserPanelRegistration.component;
  try {
    useBrowserStore.setState({ browsersById: { ...original, browser } });
    await act(() => root.render(<Panel />));
    expect(node.textContent).toContain("<button>원문</button>…");
    expect(node.querySelector("button,[data-presented]")).toBeNull();
  } finally {
    await act(() => root.unmount());
    useBrowserStore.setState({ browsersById: original });
  }
});
