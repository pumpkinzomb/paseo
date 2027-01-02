import { i18n } from "@/i18n/i18next";
import { describe, expect, it } from "vitest";
import {
  resolveSidebarWorkspaceAccessibilityLabel,
  resolveSidebarWorkspacePrimaryLabel,
} from "@/components/sidebar/sidebar-workspace-title";

describe("resolveSidebarWorkspacePrimaryLabel", () => {
  it("uses the project title above the leads only in a project summary", () => {
    const workspace = { name: "Lead agent", currentBranch: "main" };
    for (const workspaceTitleSource of ["title", "branch"] as const) {
      expect(
        resolveSidebarWorkspacePrimaryLabel({
          workspace,
          workspaceTitleSource,
          summaryProjectName: "Sunny Agent",
        }),
      ).toBe("Sunny Agent");
    }
    expect(
      resolveSidebarWorkspacePrimaryLabel({
        workspace,
        workspaceTitleSource: "title",
        summaryProjectName: null,
      }),
    ).toBe("Lead agent");
  });

  it("uses the workspace name in title mode", () => {
    const label = resolveSidebarWorkspacePrimaryLabel({
      workspace: { name: "Investigate search", currentBranch: "fix/search" },
      workspaceTitleSource: "title",
    });

    expect(label).toBe("Investigate search");
  });

  it("uses the branch name in branch mode", () => {
    const label = resolveSidebarWorkspacePrimaryLabel({
      workspace: { name: "Investigate search", currentBranch: "fix/search" },
      workspaceTitleSource: "branch",
    });

    expect(label).toBe("fix/search");
  });

  it("falls back to the workspace name in branch mode without a branch", () => {
    const label = resolveSidebarWorkspacePrimaryLabel({
      workspace: { name: "Local folder", currentBranch: null },
      workspaceTitleSource: "branch",
    });

    expect(label).toBe("Local folder");
  });
});

describe("resolveSidebarWorkspaceAccessibilityLabel", () => {
  it("includes the visible host badge with the workspace title", () => {
    const label = resolveSidebarWorkspaceAccessibilityLabel({
      workspace: { name: "Investigate search", currentBranch: "fix/search", statusBucket: "done" },
      workspaceTitleSource: "title",
      hostBadgeLabel: "Build host",
      t: i18n.t,
    });

    expect(label).toBe("Investigate search, Build host");
  });

  it("owns every visual row contributor in one accessible label", () => {
    const label = resolveSidebarWorkspaceAccessibilityLabel({
      workspace: {
        name: "Investigate search",
        currentBranch: "fix/search",
        statusBucket: "running",
      },
      workspaceTitleSource: "branch",
      leadingProjectName: "Search project",
      hostBadgeLabel: "Build host",
      pullRequestLabel: "Pull request 42",
      serviceLabel: "Service web running",
      t: i18n.t,
    });

    expect(label).toBe(
      "Search project, fix/search, Build host, Pull request 42, Service web running, Working",
    );
  });

  it("omits the idle status from the workspace label", () => {
    const label = resolveSidebarWorkspaceAccessibilityLabel({
      workspace: { name: "Investigate search", currentBranch: "fix/search", statusBucket: "done" },
      workspaceTitleSource: "title",
      leadingProjectName: "Search project",
      hostBadgeLabel: "Build host",
      t: i18n.t,
    });

    expect(label).toBe("Search project, Investigate search, Build host");
  });
});

it("shortens only repeated project prefixes on the visible title", () => {
  const title = (
    name: string,
    leadingProjectName: string | null,
    workspaceTitleSource: "title" | "branch" = "title",
  ) =>
    resolveSidebarWorkspacePrimaryLabel({
      workspace: { name, currentBranch: "dev" },
      leadingProjectName,
      workspaceTitleSource,
    });
  expect(title("Neko Agent · Chrome 연결 권한 UI", "Neko Agent")).toBe("Chrome 연결 권한 UI");
  expect(
    resolveSidebarWorkspacePrimaryLabel({
      workspace: { projectName: "Neko Agent", name: "Neko · Coordinator", currentBranch: null },
      workspaceTitleSource: "title",
    }),
  ).toBe("Coordinator");
  expect(title("Neko · Coordinator", "Neko Agent")).toBe("Coordinator");
  expect(title("Neko · Coordinator", "Studio")).toBe("Neko · Coordinator");
  expect(title("Neko Agent · Chrome", null)).toBe("Neko Agent · Chrome");
  expect(title("Studio · ", "Studio")).toBe("Studio · ");
  expect(title("Studio · Preview", "Studio", "branch")).toBe("dev");
});
