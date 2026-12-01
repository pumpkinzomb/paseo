/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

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

describe("host home", () => {
  it("browses projects without opening the create-by-default assistant route", () => {
    render(<HostIndexRoute />);
    expect(screen.getByText("Browse mini")).toBeTruthy();
  });
});
