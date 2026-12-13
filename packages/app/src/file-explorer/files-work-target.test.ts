import { describe, expect, it, vi } from "vitest";
import { composeFilesWorkTarget, resolveFilesWorkTarget } from "./files-work-target";

describe("Files task target", () => {
  const folder = { serverId: "mini", directory: "/projects/example" };
  const entry = {
    id: "worker",
    projectId: "example",
    workspaceDirectory: folder.directory,
    parentWorkspaceId: "lead",
  };
  it("uses the exact host and registered worker folder across pages", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({
        entries: [{ ...entry, workspaceDirectory: "/other/example" }],
        pageInfo: { hasMore: true, nextCursor: "2" },
      })
      .mockResolvedValueOnce({ entries: [entry], pageInfo: { hasMore: false } });
    await expect(resolveFilesWorkTarget({ ...folder, fetchPage })).resolves.toEqual({
      serverId: "mini",
      projectId: "example",
      workspaceId: "worker",
    });
    expect(fetchPage).toHaveBeenLastCalledWith("2");
  });
  it("rejects ambiguity across pages and never guesses a nested directory", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ entries: [entry], pageInfo: { hasMore: true, nextCursor: "2" } })
      .mockResolvedValueOnce({
        entries: [{ ...entry, id: "different" }],
        pageInfo: { hasMore: false },
      });
    await expect(resolveFilesWorkTarget({ ...folder, fetchPage })).resolves.toBeNull();
    await expect(
      resolveFilesWorkTarget({
        ...folder,
        directory: folder.directory + "/nested",
        fetchPage: async () => ({ entries: [entry], pageInfo: { hasMore: false } }),
      }),
    ).resolves.toBeNull();
  });
  it("switches only the visible header and keeps the owner's draft", () => {
    const target = { serverId: "mini", projectId: "prj_1", workspaceId: "wks_1" };
    const first = composeFilesWorkTarget("README를 읽고 요약해줘", target, "read")!;
    expect(composeFilesWorkTarget(first, { ...target, serverId: "book" }, "edit")).toBe(
      "Paseo target: book prj_1 wks_1 edit\n\nREADME를 읽고 요약해줘",
    );
    expect(composeFilesWorkTarget("", { ...target, workspaceId: "* other" }, "edit")).toBeNull();
  });
});
