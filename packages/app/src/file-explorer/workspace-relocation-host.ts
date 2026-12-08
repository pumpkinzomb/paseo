import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  WorkspaceRecoveryDestination,
  WorkspaceRecoveryPlan,
} from "./workspace-relocation-preflight";

export interface WorkspaceRecoveryTargetClient extends Pick<
  DaemonClient,
  "getCheckoutStatus" | "listDirectory" | "createWorkspace" | "fetchWorkspaces"
> {}

/**
 * Read destination through its existing authenticated daemon. Treat a checkout
 * error as unknown, not as proof that this is a plain folder.
 */
export async function inspectWorkspaceRecoveryFolder(
  serverId: string,
  directory: string,
  client: Pick<WorkspaceRecoveryTargetClient, "getCheckoutStatus" | "listDirectory">,
): Promise<WorkspaceRecoveryDestination | null> {
  const checkout = await client.getCheckoutStatus(directory);
  if (checkout.error) return null;
  if (!checkout.isGit) {
    const exists = await client.listDirectory(directory, ".").then(
      () => true,
      () => false,
    );
    if (!exists) return null;
    return { serverId, directory, exists: true, checkout: { isGit: false } };
  }
  return {
    serverId,
    directory: checkout.cwd,
    exists: true,
    checkout: {
      isGit: true,
      remoteUrl: checkout.remoteUrl,
      branch: checkout.currentBranch,
      repoRoot: checkout.repoRoot,
    },
  };
}

interface RecoveryWorkspacePage {
  entries: Array<{
    id: string;
    workspaceDirectory?: string;
    parentWorkspaceId?: string;
    background?: boolean;
    internal?: boolean;
    archivingAt?: string | null;
  }>;
  pageInfo: { hasMore: boolean; nextCursor?: string | null };
}

/** The host is already selected by the caller. Logically separate Lead rooms can
 * share a directory, so a matching path is not enough to pick between them. */
export async function findActiveWorkspaceAtRecoveryDirectory(
  fetchWorkspaces: (options: {
    page: { limit: number; cursor?: string };
  }) => Promise<RecoveryWorkspacePage>,
  directory: string,
): Promise<{ workspaceId: string } | null> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  const matches = new Set<string>();
  do {
    const { entries, pageInfo } = await fetchWorkspaces({
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const entry of entries) {
      if (
        entry.workspaceDirectory === directory &&
        !entry.parentWorkspaceId &&
        !entry.background &&
        !entry.internal &&
        !entry.archivingAt
      ) {
        matches.add(entry.id);
        if (matches.size > 1) throw new Error("workspace-recovery-multiple-target-rooms");
      }
    }
    if (!pageInfo.hasMore) break;
    if (!pageInfo.nextCursor || seen.has(pageInfo.nextCursor))
      throw new Error("workspace-recovery-target-inventory-incomplete");
    cursor = pageInfo.nextCursor;
    seen.add(cursor);
  } while (cursor);
  const [workspaceId] = matches;
  return workspaceId === undefined ? null : { workspaceId };
}

export async function openWorkspaceRecoveryTarget(input: {
  plan: WorkspaceRecoveryPlan;
  client: Pick<WorkspaceRecoveryTargetClient, "createWorkspace" | "fetchWorkspaces">;
  /** The caller obtains this client from the current connected host registry. */
  clientServerId: string;
  idempotencyKey: string;
}) {
  const { plan, client, clientServerId, idempotencyKey } = input;
  if (clientServerId !== plan.serverId) throw new Error("workspace-recovery-target-changed");
  const existing = await findActiveWorkspaceAtRecoveryDirectory(
    (options) => client.fetchWorkspaces(options),
    plan.directory,
  );
  if (existing) return existing;
  const created = await client.createWorkspace({
    source: { kind: "directory", path: plan.directory },
    idempotencyKey,
  });
  if (created.error || !created.workspace) {
    throw new Error(created.error ?? "workspace-recovery-target-unavailable");
  }
  return { workspaceId: created.workspace.id, workspace: created.workspace };
}
