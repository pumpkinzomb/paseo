import { describe, expect, test } from "vitest";
import { resolveSidebarProjectLeadTarget } from "./project-lead-target";

const project = {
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
};
describe("project Lead scope", () => {
  test("selects the project on the current host without selecting its active room", () => {
    const selection = { serverId: "mini", workspaceId: "evaluate-bitcoin" };
    expect(resolveSidebarProjectLeadTarget(project, selection)).toEqual(project.hosts[1]);
    expect(resolveSidebarProjectLeadTarget(project, selection)).not.toHaveProperty("workspaceId");
  });
  test("falls back to a host belonging to the clicked project only", () => {
    expect(resolveSidebarProjectLeadTarget(project, { serverId: "other" })).toEqual(
      project.hosts[0],
    );
    expect(resolveSidebarProjectLeadTarget({ hosts: [] }, null)).toBeNull();
  });
});
