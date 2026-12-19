/** The server resolves these IDs again on the authenticated owner turn. */
export interface FilesWorkTarget {
  serverId: string;
  projectId: string;
  workspaceId: string;
}
interface WorkspaceRow {
  id: string;
  projectId: string | null;
  workspaceDirectory?: string;
  background?: boolean;
  internal?: boolean;
  archivingAt?: string | null;
  archivedAt?: string | null;
}
interface WorkspacePage {
  entries: WorkspaceRow[];
  pageInfo: { hasMore: boolean; nextCursor?: string | null };
}

export async function resolveFilesWorkTarget(input: {
  serverId: string;
  directory: string;
  fetchPage: (cursor?: string) => Promise<WorkspacePage>;
}): Promise<FilesWorkTarget | null> {
  const matches = new Map<string, WorkspaceRow>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 25; page++) {
    const result = await input.fetchPage(cursor);
    for (const item of result.entries) {
      if (
        item.workspaceDirectory === input.directory &&
        !item.internal &&
        !item.background &&
        !item.archivingAt &&
        !item.archivedAt
      ) {
        matches.set(JSON.stringify([item.projectId, item.id]), item);
        if (matches.size > 1) return null;
      }
    }
    if (!result.pageInfo.hasMore) {
      const row = matches.values().next().value;
      return row?.projectId
        ? { serverId: input.serverId, projectId: row.projectId, workspaceId: row.id }
        : null;
    }
    const nextCursor = result.pageInfo.nextCursor;
    if (!nextCursor || seen.has(nextCursor)) return null;
    seen.add(nextCursor);
    cursor = nextCursor;
  }
  return null;
}

const targetHeader =
  /^Paseo target: [A-Za-z0-9_.:-]{1,128} [A-Za-z0-9_.:-]{1,128} [A-Za-z0-9_.:-]{1,128} (?:read|edit)(?:\r?\n|$)/u;

export function composeFilesWorkTarget(
  previous: string,
  target: FilesWorkTarget,
  mode: "read" | "edit",
) {
  const header = `Paseo target: ${target.serverId} ${target.projectId} ${target.workspaceId} ${mode}`;
  if (!targetHeader.test(header)) return null;
  const task = previous.replace(targetHeader, "").replace(/^\r?\n/u, "");
  // Do not send from here or infer what the user wants done. Keep their draft.
  return `${header}\n\n${task}`;
}
