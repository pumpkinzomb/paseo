import { expect, it, vi } from "vitest";
import {
  findActiveWorkspaceAtRecoveryDirectory,
  openWorkspaceRecoveryTarget,
} from "./workspace-relocation-host";

const directory = "/Volumes/ssd/trader";
const match = { id: "destination-room", workspaceDirectory: directory };

it("reuses an exact active root on the selected host beyond the first page", async () => {
  const fetchWorkspaces = vi
    .fn()
    .mockResolvedValueOnce({
      entries: [{ ...match, workspaceDirectory: directory + "-copy" }],
      pageInfo: { hasMore: true, nextCursor: "page-2" },
    })
    .mockResolvedValueOnce({
      entries: [match, { ...match, id: "child", parentWorkspaceId: match.id }],
      pageInfo: { hasMore: false },
    });
  await expect(findActiveWorkspaceAtRecoveryDirectory(fetchWorkspaces, directory)).resolves.toEqual(
    {
      workspaceId: match.id,
    },
  );
  expect(fetchWorkspaces).toHaveBeenLastCalledWith({ page: { limit: 200, cursor: "page-2" } });
});

it("does not guess between separately named active rooms sharing a path", async () => {
  const fetchWorkspaces = vi.fn().mockResolvedValue({
    entries: [match, { ...match, id: "other-room" }],
    pageInfo: { hasMore: false },
  });
  await expect(findActiveWorkspaceAtRecoveryDirectory(fetchWorkspaces, directory)).rejects.toThrow(
    "workspace-recovery-multiple-target-rooms",
  );
});

it("does not mistake a pending archive for an active workspace or a truncated list for no match", async () => {
  const fetchWorkspaces = vi
    .fn()
    .mockResolvedValueOnce({
      entries: [{ ...match, archivingAt: "now" }],
      pageInfo: { hasMore: false },
    })
    .mockResolvedValueOnce({ entries: [], pageInfo: { hasMore: true } });
  await expect(
    findActiveWorkspaceAtRecoveryDirectory(fetchWorkspaces, directory),
  ).resolves.toBeNull();
  await expect(findActiveWorkspaceAtRecoveryDirectory(fetchWorkspaces, directory)).rejects.toThrow(
    "workspace-recovery-target-inventory-incomplete",
  );
});

it("never provisions on a changed host or when a destination room already exists", async () => {
  const fetchWorkspaces = vi.fn().mockResolvedValue({
    entries: [match],
    pageInfo: { hasMore: false },
  });
  const createWorkspace = vi.fn();
  const plan = {
    action: "reconnect-git",
    serverId: "mini",
    directory,
    source: { serverId: "book", workspaceId: "original" },
    retainSourceHistory: true,
    transfersProviderSession: false,
  } as const;
  const client = { fetchWorkspaces, createWorkspace };
  await expect(
    openWorkspaceRecoveryTarget({
      plan,
      client,
      clientServerId: "book",
      idempotencyKey: "recovery",
    }),
  ).rejects.toThrow("workspace-recovery-target-changed");
  expect(fetchWorkspaces).not.toHaveBeenCalled();
  await expect(
    openWorkspaceRecoveryTarget({
      plan,
      client,
      clientServerId: "mini",
      idempotencyKey: "recovery",
    }),
  ).resolves.toEqual({ workspaceId: match.id });
  expect(createWorkspace).not.toHaveBeenCalled();
});
