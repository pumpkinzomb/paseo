import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { useHostRuntimeClient } from "@/runtime/host-runtime";

const MUSE_LOGGED_OUT_MESSAGE = "Run `muse login` or set META_API_KEY";

export function isMuseConnectAvailable(provider: string, error: string | null): boolean {
  return (
    provider === "muse" &&
    (error === MUSE_LOGGED_OUT_MESSAGE || error === `${MUSE_LOGGED_OUT_MESSAGE}.`)
  );
}

/** Usage unavailability alone does not indicate that an account needs to sign in. */
export function canConnectMuseFromUsage(
  sourceId: string,
  entry: Pick<ProviderSnapshotEntry, "provider" | "enabled" | "status" | "error"> | undefined,
): boolean {
  return (
    sourceId === "muse" &&
    entry?.enabled === true &&
    entry.status === "error" &&
    isMuseConnectAvailable(entry.provider, entry.error?.trim() ?? null)
  );
}

type LoginClient = Pick<
  NonNullable<ReturnType<typeof useHostRuntimeClient>>,
  "fetchWorkspaces" | "createTerminal"
>;

function loginDirectory(path: string): string | null {
  // Do not inherit a project's environment or execute login from its checkout.
  if (path.startsWith("/") && !path.startsWith("//")) return "/";
  return /^[a-z]:[\\/]/i.exec(path)?.[0] ?? null;
}

export async function startMuseLogin(client: LoginClient, noWorkspace: string, failed: string) {
  const { entries } = await client.fetchWorkspaces({ page: { limit: 30 } });
  for (const workspace of entries) {
    if (workspace.internal || workspace.background || workspace.archivingAt) continue;
    const cwd = loginDirectory(workspace.workspaceDirectory ?? workspace.projectRootPath);
    if (!cwd) continue;
    const { terminal, error } = await client.createTerminal(cwd, "Muse Code login", undefined, {
      workspaceId: workspace.id,
      command: "muse",
      args: ["login"],
    });
    if (!terminal) throw new Error(error ?? failed);
    return { id: terminal.id, cwd: terminal.cwd };
  }
  throw new Error(noWorkspace);
}
