// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionCoordinationRoleButton } from "./session-coordination-role-button";

const mock = vi.hoisted(() => ({ session: undefined as unknown, save: vi.fn(), toast: vi.fn() }));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: (selector: (state: unknown) => unknown) =>
    selector({ sessions: { book: mock.session } }),
}));
vi.mock("@/contexts/toast-context", () => ({ useToast: () => ({ error: mock.toast }) }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const renderButton = () => <SessionCoordinationRoleButton serverId="book" agentId="same-session" />;
function context(role?: string, localOwner = true) {
  return {
    serverInfo: { localCredentialAuth: localOwner, features: { entityMetadata: true } },
    client: { isConnected: true, setAgentMetadata: mock.save },
    agents: new Map([
      [
        "same-session",
        {
          workspaceId: "project",
          labels: { "paseo.parent-agent-id": "existing-parent" },
          metadata: role ? { "paseo.coordination-role": role } : {},
        },
      ],
    ]),
    agentDetails: new Map(),
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("changes both ways on the same session and waits for daemon state", async () => {
  mock.save.mockResolvedValue({});
  mock.session = context();
  const view = render(renderButton());
  fireEvent.click(
    screen.getByRole("button", { name: "projectLeads.currentWorker · projectLeads.switchToLead" }),
  );
  await waitFor(() =>
    expect(mock.save).toHaveBeenCalledWith("same-session", { "paseo.coordination-role": "lead" }),
  );
  expect(
    screen.getByRole("button", { name: "projectLeads.currentWorker · projectLeads.switchToLead" }),
  ).toBeTruthy();
  mock.session = context("lead");
  view.rerender(renderButton());
  fireEvent.click(
    screen.getByRole("button", { name: "projectLeads.currentLead · projectLeads.switchToWorker" }),
  );
  await waitFor(() =>
    expect(mock.save).toHaveBeenCalledWith("same-session", { "paseo.coordination-role": "worker" }),
  );
});

it("does not offer the switch on a non-owner connection", () => {
  mock.session = context("worker", false);
  render(renderButton());
  expect(screen.getByText("projectLeads.currentWorker")).toBeTruthy();
  expect(screen.queryByTestId("session-coordination-role-switch")).toBeNull();
});
