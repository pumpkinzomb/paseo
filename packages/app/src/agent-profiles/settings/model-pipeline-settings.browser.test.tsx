import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { it, vi, expect } from "vitest";
import { page } from "vitest/browser";
import { PortalProvider } from "@gorhom/portal";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
import type { AgentProfileListUpdater } from "../internal/profile-write-queue";
import { PipelineAssignments } from "./model-pipeline-settings";

it.each([true, false])(
  "shows the correct empty default for host support %s",
  async (callerDefaults) => {
    vi.stubGlobal("React", React);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const scopes = createActionScopeStore();
    const actions = createActionRegistry({ scopes });
    const save = vi.fn(async () => true);
    try {
      await act(async () =>
        root.render(
          <ActionRegistryProvider actions={actions} scopes={scopes}>
            <PortalProvider>
              <PipelineAssignments profiles={[]} save={save} callerDefaults={callerDefaults} />
              <FloatingPanelPortalHost />
            </PortalProvider>
          </ActionRegistryProvider>,
        ),
      );
      await page.getByTestId("model-pipeline-roles-toggle").click();
      for (const role of ["worker", "advisor", "reviewer", "explorer"])
        await expect
          .element(page.getByTestId("pipeline-" + role))
          .toHaveTextContent(callerDefaults ? "Auto · Current provider" : "Unassigned");
      expect(save).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);

it.each(["fixed", "auto"])(
  "shows the four host roles and saves %s without changing the other roles",
  async (mode) => {
    vi.stubGlobal("React", React);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const profiles: AgentProfile[] = [
      { id: "a", name: "Expert", provider: "claude", model: "opus", pipelineRoles: ["reviewer"] },
      { id: "b", name: "Builder", provider: "codex", model: "sol" },
      { id: "c", name: "Automatic", provider: "codex" },
    ];
    const save = vi.fn(async (update: AgentProfileListUpdater) => {
      expect(update(profiles)).toEqual([
        profiles[0],
        ...(mode === "fixed"
          ? [{ ...profiles[1], pipelineRoles: ["advisor"] }, profiles[2]]
          : [
              profiles[1],
              { ...profiles[2], pipelineRoles: ["advisor"], pipelineAutoRoles: ["advisor"] },
            ]),
      ]);
      return true;
    });
    const scopes = createActionScopeStore();
    const actions = createActionRegistry({ scopes });
    try {
      await act(async () =>
        root.render(
          <ActionRegistryProvider actions={actions} scopes={scopes}>
            <PortalProvider>
              <PipelineAssignments profiles={profiles} save={save} />
              <FloatingPanelPortalHost />
            </PortalProvider>
          </ActionRegistryProvider>,
        ),
      );
      await page.getByTestId("model-pipeline-roles-toggle").click();
      for (const role of ["worker", "explorer", "reviewer", "advisor"])
        await expect.element(page.getByTestId("pipeline-" + role)).toBeVisible();
      await page.getByTestId("pipeline-advisor").getByRole("button").click();
      await page
        .getByText(mode === "fixed" ? "Builder · codex · sol" : "Auto · Automatic · codex", {
          exact: true,
        })
        .click();
      expect(save).toHaveBeenCalledOnce();
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);
