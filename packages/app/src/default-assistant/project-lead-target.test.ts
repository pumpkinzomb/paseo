import { describe, expect, test } from "vitest";
import type { SidebarWorkspacePlacement } from "@/hooks/sidebar-workspaces-view-model";
import { resolveSidebarProjectLeadTarget } from "./project-lead-target";

function workspace(
  serverId: string,
  workspaceId: string,
  workspaceDirectory: string,
  overrides: Partial<SidebarWorkspacePlacement> = {},
): SidebarWorkspacePlacement {
  return {
    workspaceKey: `${serverId}:${workspaceId}`,
    projectKind: "git",
    projectViewKey: "project",
    projectName: "Project",
    workspaceKind: "worktree",
    name: workspaceId,
    serverId,
    workspaceId,
    workspaceDirectory,
    ...overrides,
  };
}

const branch = workspace("book", "branch", "/tmp/worktree");
const root = workspace("book", "root", "/repo");
const mini = workspace("mini", "root", "/mini/repo");
const project = {
  viewKey: "project",
  hosts: [
    {
      serverId: "book",
      projectId: "book-project",
      iconWorkingDir: "/repo",
      worktreeSupport: "supported" as const,
    },
    {
      serverId: "mini",
      projectId: "mini-project",
      iconWorkingDir: "/mini/repo",
      worktreeSupport: "supported" as const,
    },
  ],
  workspaces: [branch, root, mini],
};

describe("project Lead scope", () => {
  test("keeps the exact active workspace and host in the clicked project", () => {
    expect(
      resolveSidebarProjectLeadTarget(project, { serverId: "book", workspaceId: "branch" }),
    ).toBe(branch);
    expect(
      resolveSidebarProjectLeadTarget(project, { serverId: "mini", workspaceId: "root" }),
    ).toBe(mini);
  });
  test("uses the clicked project's root on the current host if the active workspace belongs elsewhere", () => {
    expect(
      resolveSidebarProjectLeadTarget(project, { serverId: "book", workspaceId: "elsewhere" }),
    ).toBe(root);
  });
  test("never resolves an unrelated or background workspace for an empty project", () => {
    const workspaces = [
      workspace("book", "other", "/repo", { projectViewKey: "other" }),
      workspace("book", "worker", "/repo", { background: true }),
    ];
    expect(resolveSidebarProjectLeadTarget({ ...project, workspaces }, null)).toBeNull();
  });
});
