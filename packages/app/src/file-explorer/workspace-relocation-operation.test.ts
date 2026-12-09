import { expect, it, vi } from "vitest";
import { previewWorkspaceRecovery } from "./workspace-relocation-operation";
import type { WorkspaceRecoveryDestination } from "./workspace-relocation-preflight";

const source = {
  serverId: "book",
  workspaceId: "old",
  directory: "/Volumes/ssd/repo",
  projectKey: "remote:github.com/org/repo",
  branch: "main",
};
const target = { serverId: "mini", directory: "/Volumes/ssd/repo" };
const destination: WorkspaceRecoveryDestination = {
  ...target,
  exists: true,
  checkout: {
    isGit: true,
    remoteUrl: "git@github.com:org/repo",
    branch: "main",
    repoRoot: target.directory,
  },
};
function fixture() {
  return {
    inspect: vi.fn(async (): Promise<WorkspaceRecoveryDestination | null> => destination),
    readSource: vi.fn(() => source),
    openTarget: vi.fn(async () => ({ workspaceId: "existing-mini-workspace" })),
  };
}

it("does not act until confirmation and opens the selected host exactly once", async () => {
  const runtime = fixture();
  const result = await previewWorkspaceRecovery({
    source,
    target,
    action: "reconnect-git",
    runtime,
  });
  expect(runtime.openTarget).not.toHaveBeenCalled();
  if (!result.ok) throw new Error("Expected valid preview");
  const outcomes = await Promise.all([result.openWorkspace(), result.openWorkspace()]);
  expect(outcomes.map((x) => x.workspaceId)).toEqual([
    "existing-mini-workspace",
    "existing-mini-workspace",
  ]);
  expect(runtime.inspect.mock.calls).toEqual([
    [target.serverId, target.directory],
    [target.serverId, target.directory],
  ]);
  expect(runtime.openTarget).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      serverId: "mini",
      source: { serverId: "book", workspaceId: "old" },
      retainSourceHistory: true,
    }),
  );
});

it("does not start work if the drive disappears after a valid preview", async () => {
  const runtime = fixture();
  const result = await previewWorkspaceRecovery({
    source,
    target,
    action: "reconnect-git",
    runtime,
  });
  if (!result.ok) throw new Error("Expected valid preview");
  runtime.inspect.mockResolvedValueOnce(null);
  await expect(result.openWorkspace()).rejects.toThrow("workspace-recovery-destination-changed");
  expect(runtime.openTarget).not.toHaveBeenCalled();
});

it("does not open a destination if the source changes while rechecking the other host", async () => {
  const runtime = fixture();
  const result = await previewWorkspaceRecovery({
    source,
    target,
    action: "reconnect-git",
    runtime,
  });
  if (!result.ok) throw new Error("Expected valid preview");
  runtime.inspect.mockImplementationOnce(async () => {
    runtime.readSource.mockReturnValue({ ...source, workspaceId: "another-room" });
    return destination;
  });
  await expect(result.openWorkspace()).rejects.toThrow("workspace-recovery-source-changed");
  expect(runtime.openTarget).not.toHaveBeenCalled();
});

it("uses the reviewed source and target even if the caller mutates the input objects", async () => {
  const runtime = fixture();
  const requestedSource = { ...source };
  const requestedTarget = { ...target };
  const result = await previewWorkspaceRecovery({
    source: requestedSource,
    target: requestedTarget,
    action: "reconnect-git",
    runtime,
  });
  if (!result.ok) throw new Error("Expected valid preview");
  requestedTarget.serverId = "wrong-host";
  requestedSource.projectKey = "wrong-project";
  await result.openWorkspace();
  expect(runtime.inspect).toHaveBeenLastCalledWith(target.serverId, target.directory);
  expect(runtime.openTarget).toHaveBeenCalledTimes(1);
});

it("returns a Files-only binding without creating or selecting a room", async () => {
  const runtime = fixture();
  const result = await previewWorkspaceRecovery({
    source,
    target,
    action: "reconnect-git",
    runtime,
  });
  if (!result.ok) throw new Error("Expected valid preview");
  await expect(result.confirmFiles()).resolves.toEqual(target);
  expect(runtime.inspect).toHaveBeenCalledTimes(2);
  expect(runtime.openTarget).not.toHaveBeenCalled();
});

it("does not bind Files if the target is lost after the preview", async () => {
  const runtime = fixture();
  const result = await previewWorkspaceRecovery({
    source,
    target,
    action: "reconnect-git",
    runtime,
  });
  if (!result.ok) throw new Error("Expected valid preview");
  runtime.inspect.mockResolvedValueOnce(null);
  await expect(result.confirmFiles()).rejects.toThrow("workspace-recovery-destination-changed");
  expect(runtime.openTarget).not.toHaveBeenCalled();
});
