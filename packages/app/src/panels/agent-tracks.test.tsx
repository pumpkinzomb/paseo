// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { PaseoSubagentRow } from "@/subagents/select";
import { AgentSubagentsTrack } from "./agent-tracks";

const mocks = vi.hoisted(() => ({
  useSubagentsForParent: vi.fn(),
  archive: vi.fn(),

  detach: vi.fn(),
}));

vi.mock("@/project-leads/track", () => ({ ProjectLeadsTrack: () => null }));
vi.mock("@/background-work", () => ({
  BackgroundWorkTrack: () => null,
  createHostBackgroundWorkModel: vi.fn(),
}));
vi.mock("@/composer/diff-stat-pill", () => ({ WorkspaceDiffStatPill: () => null }));
vi.mock("@/composer/task-list", () => ({ AgentTaskList: () => null }));
vi.mock("@/panels/pane-context", () => ({ usePaneContext: () => ({ tabId: "lead-tab" }) }));
vi.mock("@/hooks/use-settings", () => ({
  useSettings: (selector: (value: object) => unknown) => selector({}),
}));
vi.mock("@/plugins", () => ({ PluginComposerPills: () => null }));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: () => true,
}));
vi.mock("@/subagents", () => ({
  useSubagentsForParent: mocks.useSubagentsForParent,

  useArchiveSubagent: () => mocks.archive,
  useDetachSubagent: () => mocks.detach,
  useSubagentSheetTab: () => () => null,
}));
vi.mock("@/subagents/parent", () => ({ ParentAgentPill: () => null }));
vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent: vi.fn() }));
vi.mock("@/workspace-tabs/open-beside", () => ({ openPreferredWorkspaceTarget: vi.fn() }));
vi.mock("@/workspace-tabs/open-supporting-view", () => ({ openComposerChanges: vi.fn() }));
vi.mock("@/constants/layout", () => ({ useIsCompactFormFactor: () => false }));
vi.mock("@/components/provider-icons", () => ({ useProviderIcon: () => null }));
vi.mock("@/panels/agent-facts-line", () => ({
  AgentFactsCatalog: () => null,
  useAgentFactsLine: () => "",
}));
vi.mock("@/panels/panel-manifest", () => ({ getPanelManifest: () => ({}) }));
vi.mock("@/runtime/host-runtime", () => ({ useHosts: () => [] }));
vi.mock("@/screens/workspace/sheet-pane", () => ({ useSheetPanePage: () => () => null }));
vi.mock("@/screens/workspace/workspace-tab-presentation", () => ({ WorkspaceTabIcon: () => null }));
vi.mock("@/components/ui/pane-content-toolbar", () => ({
  ToolbarButton: ({ testID }: { testID: string }) => <button type="button" data-testid={testID} />,
  paneContentToolbarIconSize: () => 16,
}));
vi.mock("@/composer/tracks", () => ({
  ComposerTrackBar: ({ children }: { children: ReactNode }) => children,
  ComposerTrackActions: ({ children }: { children: ReactNode }) => children,
  ComposerTrackPill: ({
    children,
    segments,
  }: {
    children: ReactNode;
    segments: readonly { text: string }[];
  }) => (
    <>
      <span data-testid="subagent-pill-label">{segments.map((item) => item.text).join(" ")}</span>
      {children}
    </>
  ),
  ComposerTrackRow: ({
    children,
    testID,
  }: {
    children: ReactNode | ((state: { active: boolean }) => ReactNode);
    testID: string;
  }) => (
    <div data-testid={testID}>
      {typeof children === "function" ? children({ active: true }) : children}
    </div>
  ),
}));
vi.mock("@/hosts/use-host-badges", () => ({ useHostBadges: () => new Map() }));
vi.mock("@/stores/session-store-hooks", () => ({ useWorkspaceFields: () => null }));
vi.mock("@/components/sidebar/workspace-meta-row", () => ({
  selectWorkspaceMetaFacts: () => null,
  WorkspaceMetaLine: () => null,
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const staff: PaseoSubagentRow = {
  kind: "paseo",
  hasBusyDescendant: false,
  address: { serverId: "mini", agentId: "staff" },
  id: "staff",
  provider: "codex",
  title: "Trader · 다온 (PM)",
  description: null,
  subtitle: null,
  status: "idle",
  turn: { phase: "idle", cancellationRequestId: null },
  requiresAttention: false,
  createdAt: new Date("2026-12-03T00:00:00Z"),
};

afterEach(cleanup);

it("shows the authorized idle child in a parent preview without archive or detach controls", () => {
  mocks.useSubagentsForParent.mockReturnValue([staff]);
  render(<AgentSubagentsTrack serverId="mini" workspaceId="trader" agentId="lead" readOnly />);

  expect(mocks.useSubagentsForParent).toHaveBeenCalledWith({
    serverId: "mini",
    parentAgentId: "lead",
    includeArchived: true,
  });
  expect(screen.getByTestId("subagent-pill-label").textContent).toBe("subagents.pillLabelOne");
  expect(screen.getByTestId("subagents-track-row-staff").textContent).toContain("Trader · 다온");
  expect(screen.queryByTestId("subagents-track-archive-finished")).toBeNull();
  expect(screen.queryByTestId("subagents-track-archive-staff")).toBeNull();
  expect(screen.queryByTestId("subagents-track-detach-staff")).toBeNull();
});

it("retains existing child management controls in the active composer", () => {
  mocks.useSubagentsForParent.mockReturnValue([staff]);
  render(<AgentSubagentsTrack serverId="mini" workspaceId="trader" agentId="lead" />);

  expect(screen.getByTestId("subagents-track-archive-staff")).toBeTruthy();
  expect(screen.getByTestId("subagents-track-detach-staff")).toBeTruthy();
});

it("does not insert an empty roster into a parent preview", () => {
  mocks.useSubagentsForParent.mockReturnValue([]);
  render(<AgentSubagentsTrack serverId="mini" workspaceId="trader" agentId="lead" readOnly />);

  expect(screen.queryByTestId("subagent-pill-label")).toBeNull();
});
