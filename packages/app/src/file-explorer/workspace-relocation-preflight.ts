import { isGitHubHost, parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";

export interface WorkspaceRecoverySource {
  serverId: string;
  workspaceId: string;
  projectKey: string;
  branch: string | null;
}

export interface WorkspaceRecoveryDestination {
  serverId: string;
  directory: string;
  exists: boolean;
  checkout:
    | { isGit: false }
    | { isGit: true; remoteUrl: string | null; branch: string | null; repoRoot: string };
}

export interface WorkspaceRecoveryPlan {
  action: "reconnect-git" | "open-separate-directory";
  serverId: string;
  directory: string;
  source: { serverId: string; workspaceId: string };
  retainSourceHistory: true;
  /** A separate host cannot resume provider-local state by moving a directory. */
  transfersProviderSession: false;
}

function repositoryKey(remoteUrl: string | null): string | null {
  const remote = remoteUrl && parseGitRemoteLocation(remoteUrl);
  if (!remote) return null;
  const host = remote.port ? `${remote.host}:${remote.port}` : remote.host;
  return `remote:${host}/${isGitHubHost(remote.host) ? remote.path.toLowerCase() : remote.path}`;
}

function subfolderOf(checkoutRoot: string, folder: string): string | null {
  const trim = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/, "");
  const root = trim(checkoutRoot);
  const path = trim(folder);
  if (!root || !path) return null;
  if (root === path) return "";
  if (!path.startsWith(root + "/")) return null;
  const subfolder = path.slice(root.length + 1);
  if (subfolder.split("/").some((part) => !part || part === "." || part === "..")) return null;
  return subfolder;
}

/**
 * Pure read-only interpretation of facts returned by the explicitly selected host.
 * The caller must verify the target again on apply; this never writes Git or the source.
 */
export function planWorkspaceRecovery(input: {
  source: WorkspaceRecoverySource;
  destination: WorkspaceRecoveryDestination;
  action: WorkspaceRecoveryPlan["action"];
}):
  | { ok: true; plan: WorkspaceRecoveryPlan }
  | {
      ok: false;
      reason:
        | "folder-missing"
        | "not-a-checkout"
        | "repository-unverified"
        | "different-checkout"
        | "not-a-plain-folder";
    } {
  const { source, destination, action } = input;
  if (!destination.exists || !destination.serverId || !destination.directory)
    return { ok: false, reason: "folder-missing" };
  if (action === "reconnect-git") {
    const checkout = destination.checkout;
    if (!checkout.isGit) return { ok: false, reason: "not-a-checkout" };
    const key = repositoryKey(checkout.remoteUrl);
    if (!key || !source.projectKey.startsWith("remote:"))
      return { ok: false, reason: "repository-unverified" };
    const subfolder = subfolderOf(checkout.repoRoot, destination.directory);
    const fullKey = subfolder ? `${key}#subdir:${subfolder}` : key;
    if (
      subfolder === null ||
      fullKey !== source.projectKey ||
      (source.branch !== null && checkout.branch !== source.branch)
    ) {
      return { ok: false, reason: "different-checkout" };
    }
  } else if (destination.checkout.isGit) {
    return { ok: false, reason: "not-a-plain-folder" };
  }
  return {
    ok: true,
    plan: {
      action,
      serverId: destination.serverId,
      directory: destination.directory,
      source: { serverId: source.serverId, workspaceId: source.workspaceId },
      retainSourceHistory: true,
      transfersProviderSession: false,
    },
  };
}
