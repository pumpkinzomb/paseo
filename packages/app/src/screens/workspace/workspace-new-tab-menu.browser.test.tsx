import React from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { Text } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { LeadCreationTarget } from "@/default-assistant/lead-creation";
import { WorkspaceNewTabMenuContent } from "./workspace-new-tab-menu";

const launch = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-shortcut-keys", () => ({
  useShortcutKeys: (id: string | null) => (id === "new-lead" ? [["mod", "shift", "L"]] : null),
}));
vi.mock("@/workspace-tabs/launcher", () => ({
  useWorkspaceTabLaunchCatalog: () => [
    {
      id: "tabs",
      label: null,
      items: [{ id: "agent", label: "Agent", disabled: false, panelKind: "draft", launch }],
    },
  ],
}));
vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => [{ serverId: "remote-host", label: "Remote host" }],
}));
vi.mock("@/stores/session-store-hooks", () => ({
  useWorkspace: () => ({ title: "Selected workspace", workspaceDirectory: "/repo" }),
}));
vi.mock("@/default-assistant/lead-creation-sheet", () => ({
  LeadCreationSheet: ({ target }: { target: LeadCreationTarget }) => (
    <div data-testid="lead-confirmation">{JSON.stringify(target)}</div>
  ),
}));

beforeEach(() => {
  launch.mockClear();
  vi.stubGlobal("React", React);
});
afterEach(cleanup);

it("opens the exact workspace Lead picker from above Agent and keeps it open as the menu closes", async () => {
  render(
    <DropdownMenu>
      <DropdownMenuTrigger testID="open-menu">
        <Text>Open menu</Text>
      </DropdownMenuTrigger>
      <WorkspaceNewTabMenuContent
        serverId="remote-host"
        workspaceId="workspace-2"
        purpose="primary"
        host="main"
        panePanelKinds={[]}
      />
    </DropdownMenu>,
  );
  await page.getByTestId("open-menu").click();
  const lead = await screen.findByTestId("workspace-new-tab-menu-lead");
  const agent = screen.getByTestId("workspace-new-tab-menu-agent");
  expect(lead.nextElementSibling).toBe(agent);
  expect(within(lead).getByText(/L$/)).toBeTruthy();
  expect(screen.queryByTestId("lead-confirmation")).toBeNull();

  await page.getByTestId("workspace-new-tab-menu-lead").click();
  const modal = await screen.findByTestId("lead-confirmation");
  expect(JSON.parse(modal.textContent ?? "")).toEqual({
    serverId: "remote-host",
    hostLabel: "Remote host",
    workspaceId: "workspace-2",
    workspaceLabel: "Selected workspace",
    cwd: "/repo",
  });
  expect(launch).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByTestId("workspace-new-tab-menu-agent")).toBeNull());
  expect(screen.getByTestId("lead-confirmation")).toBe(modal);
});
