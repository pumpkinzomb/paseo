import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceSessionDeleteItem } from "./workspace-session-delete-item";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mocks = vi.hoisted(() => ({ remove: vi.fn(), pending: false, supported: true }));
vi.mock("@/hooks/use-delete-workspace-sessions", () => ({
  useDeleteWorkspaceSessions: () => ({
    pending: mocks.pending,
    remove: mocks.supported ? mocks.remove : undefined,
  }),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: () => "삭제" }) }));

interface MenuItemProps {
  children: ReactNode;
  onSelect?: () => void;
  disabled?: boolean;
  destructive?: boolean;
}
vi.mock("@/components/ui/dropdown-menu", () => ({
  useDropdownMenuClose: () => undefined,
  DropdownMenuItem: (props: MenuItemProps) => (
    <button
      type="button"
      data-surface="dropdown"
      data-destructive={props.destructive}
      disabled={props.disabled}
      onClick={props.onSelect}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("@/components/ui/context-menu", () => ({
  ContextMenuItem: (props: MenuItemProps) => (
    <button
      type="button"
      data-surface="context"
      data-destructive={props.destructive}
      disabled={props.disabled}
      onClick={props.onSelect}
    >
      {props.children}
    </button>
  ),
}));

const host = document.createElement("div");
document.body.appendChild(host);
const root = createRoot(host);
beforeEach(() => {
  mocks.pending = false;
  mocks.supported = true;
  mocks.remove.mockReset();
});
afterEach(async () => {
  await act(async () => root.render(null));
});

async function showItem(surface: "context" | "dropdown") {
  await act(async () =>
    root.render(
      <WorkspaceSessionDeleteItem
        serverId="host"
        workspaceId="w"
        workspaceKey="key"
        surface={surface}
      />,
    ),
  );
  const buttons = host.querySelectorAll("button");
  expect(buttons).toHaveLength(1);
  return buttons[0]!;
}

it.each(["dropdown", "context"] as const)(
  "%s exposes one guarded Delete action",
  async (surface) => {
    const button = await showItem(surface);
    expect(button.dataset.surface).toBe(surface);
    expect(button.dataset.destructive).toBe("true");
    expect(button.textContent).toBe("삭제");
    button.click();
    expect(mocks.remove).toHaveBeenCalledTimes(1);
  },
);

it("prevents a duplicate delete while pending", async () => {
  mocks.pending = true;
  const button = await showItem("dropdown");
  expect(button.disabled).toBe(true);
  button.click();
  expect(mocks.remove).not.toHaveBeenCalled();
});

it("does not request deletion from an unsupported host", async () => {
  mocks.supported = false;
  const button = await showItem("dropdown");
  expect(button.disabled).toBe(true);
  button.click();
  expect(mocks.remove).not.toHaveBeenCalled();
});
