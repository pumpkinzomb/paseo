/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  selection: null as { serverId: string; workspaceId: string } | null,
  exists: false,
}));
vi.mock("expo-router", () => ({
  Redirect: () => <span>Restore workspace</span>,
}));
vi.mock("@/stores/session-store-hooks", () => ({
  useHasHydratedWorkspaces: () => true,
  useWorkspaceExists: () => state.exists,
}));
vi.mock("@/stores/navigation-active-workspace-store", () => ({
  useLastWorkspaceSelection: () => state.selection,
  useIsLastWorkspaceSelectionHydrated: () => true,
}));

vi.mock("@/screens/open-project-screen", () => ({
  OpenProjectScreen: ({ preferredHostId }: { preferredHostId: string }) => (
    <span>Browse {preferredHostId}</span>
  ),
}));
vi.mock("@/components/host-route-bootstrap-boundary", () => ({
  HostRouteBootstrapBoundary: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/navigation/host-route-context", () => ({
  useHostRouteServerId: () => "mini",
}));
vi.mock("@/screens/startup-splash-screen", () => ({ StartupSplashScreen: () => null }));
vi.mock("@/default-assistant/screen", () => ({
  DefaultAssistantScreen: () => {
    throw new Error("Browsing a host must not open the assistant creation screen");
  },
}));

import HostIndexRoute from "@/app/h/[serverId]/index";

afterEach(() => {
  cleanup();
  state.selection = null;
  state.exists = false;
});

describe("host home", () => {
  it("restores an existing workspace on the selected host", () => {
    state.selection = { serverId: "mini", workspaceId: "existing" };
    state.exists = true;
    render(<HostIndexRoute />);
    expect(screen.getByText("Restore workspace")).toBeTruthy();
  });

  it("uses the current host picker when its saved workspace is missing", () => {
    state.selection = { serverId: "mini", workspaceId: "missing" };
    render(<HostIndexRoute />);
    expect(screen.getByText("Browse mini")).toBeTruthy();
  });

  it("browses projects without opening the create-by-default assistant route", () => {
    render(<HostIndexRoute />);
    expect(screen.getByText("Browse mini")).toBeTruthy();
  });
});
