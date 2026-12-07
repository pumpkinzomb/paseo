import React, { useCallback } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useActionRegistry } from "@/actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { WorkspaceLeadShortcut } from "./lead-creation-shortcut";
import type { LeadCreationTarget } from "./lead-creation";

vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getHosts: () => [
      { serverId: "active-host", label: "Active host" },
      { serverId: "other-host", label: "Other host" },
    ],
  }),
}));
vi.mock("@/stores/session-store-hooks", () => ({
  useWorkspace: (host: string, workspace: string) => ({
    title: workspace,
    workspaceDirectory: `/${host}/${workspace}`,
  }),
}));
vi.mock("./lead-creation-sheet", () => ({
  LeadCreationSheet: ({ target }: { target: LeadCreationTarget }) => (
    <div data-testid="lead-sheet">{JSON.stringify(target)}</div>
  ),
}));

function DispatchShortcutButton() {
  const dispatcher = useActionRegistry();
  const handleClick = useCallback(() => {
    dispatcher.dispatch("paseo/workspace.lead.new");
  }, [dispatcher]);
  return (
    <button type="button" onClick={handleClick}>
      Use shortcut
    </button>
  );
}

beforeEach(() => vi.stubGlobal("React", React));
afterEach(cleanup);

it("opens only the focused workspace even if another host and workspace remain mounted", () => {
  render(
    <CoreRegistriesProvider>
      <WorkspaceLeadShortcut active serverId="active-host" workspaceId="active-project" />
      <WorkspaceLeadShortcut active={false} serverId="other-host" workspaceId="other-project" />
      <DispatchShortcutButton />
    </CoreRegistriesProvider>,
  );
  expect(screen.queryByTestId("lead-sheet")).toBeNull();
  fireEvent.click(screen.getByText("Use shortcut"));
  expect(JSON.parse(screen.getByTestId("lead-sheet").textContent ?? "")).toEqual({
    serverId: "active-host",
    hostLabel: "Active host",
    workspaceId: "active-project",
    workspaceLabel: "active-project",
    cwd: "/active-host/active-project",
  });
});
