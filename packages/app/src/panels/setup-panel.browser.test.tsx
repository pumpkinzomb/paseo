import React from "react";
import { cleanup, render } from "@testing-library/react";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import type { WorkspaceSetupSnapshot } from "@/stores/workspace-setup-store";
import { useWorkspaceSetupStore } from "@/stores/workspace-setup-store";
import { en } from "@/i18n/resources/en";
import { setupPanelRegistration } from "./setup-panel";

const fixture = vi.hoisted(() => ({
  emitObservationFailure: false,
  runSetup: vi.fn(),
  retrySupported: true,
}));

vi.mock("@/panels/pane-context", () => ({
  usePaneContext: () => ({ serverId: "server", target: { kind: "setup", workspaceId: "task" } }),
}));
vi.mock("@/components/retained-panel", () => ({ useRetainedPanelActive: () => true }));
vi.mock("@/hooks/use-app-visible", () => ({ useAppActivelyVisible: () => true }));
vi.mock("@/stores/session-store-hooks", () => ({
  useWorkspaceFields: (
    _serverId: string,
    _workspaceId: string,
    selector: (workspace: object) => unknown,
  ) =>
    selector({
      workspacePurpose: "task",
      workspaceKind: "worktree",
      creatorAgent: { serverId: "server" },
    }),
}));
vi.mock("@/runtime/host-features", () => ({
  useHostFeature: (_serverId: string, feature: string) =>
    feature === "workspaceSetupObservation" || fixture.retrySupported,
}));
vi.mock("@/runtime/host-runtime", () => {
  const client = {
    runWorkspaceSetup: fixture.runSetup,
    observeWorkspaceSetup: () => ({
      subscribe: ({ error }: { error(error: Error): void }) => {
        if (fixture.emitObservationFailure) error(new Error("Connection temporarily lost"));
        return () => {};
      },
      release: async () => {},
    }),
  };
  return { useHostRuntimeClient: () => client };
});

const SetupPanel = setupPanelRegistration.component;
const i18n = createInstance();

beforeEach(async () => {
  fixture.emitObservationFailure = false;
  fixture.retrySupported = true;
  fixture.runSetup.mockReset();
  useWorkspaceSetupStore.setState({ snapshots: {} });
  if (!i18n.isInitialized) await i18n.init({ lng: "en", resources: { en: { translation: en } } });
});
afterEach(cleanup);

function show(snapshot: Partial<WorkspaceSetupSnapshot> = {}) {
  useWorkspaceSetupStore.getState().applySnapshot({
    serverId: "server",
    workspaceId: "task",
    snapshot: {
      status: "failed",
      error: null,
      detail: {
        type: "worktree_setup",
        branchName: "task",
        worktreePath: "/task",
        log: "",
        commands: [],
      },
      ...snapshot,
    },
  });
  return render(
    <I18nextProvider i18n={i18n}>
      <SetupPanel />
    </I18nextProvider>,
  );
}

describe("Setup panel diagnostics", () => {
  it("keeps the exact setup error visible across an observation failure and supports retry", async () => {
    fixture.emitObservationFailure = true;
    fixture.runSetup.mockResolvedValue({
      started: false,
      error: "The previous writer is still busy",
    });
    const error = "Task dependency preparation: the verified donor is unavailable";
    show({ error });

    await expect.element(page.getByText("Dependency preparation failed")).toBeVisible();
    await expect.element(page.getByTestId("workspace-setup-error-detail")).toHaveTextContent(error);
    await expect.element(page.getByText("Connection temporarily lost")).toBeVisible();
    await page.getByRole("button", { name: "Retry setup" }).click();
    await expect.element(page.getByText("The previous writer is still busy")).toBeVisible();
    expect(fixture.runSetup).toHaveBeenCalledWith("task");
  });

  it("shows a fallback without inventing a failure reason or offering an unavailable retry", async () => {
    fixture.retrySupported = false;
    show();
    await expect.element(page.getByText("Setup failed before any commands ran")).toBeVisible();
    await expect.element(page.getByText(/host didn’t report a reason/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Retry setup" })).not.toBeInTheDocument();
  });
});
