// Shared by local MCP and connected-host discovery. Keep IDs and paths exact.
const PAGE_BYTES = 6 * 1024;

interface WorkspaceRow {
  workspaceId: string;
  projectId: string;
  title?: string | null;
  metadata: Record<string, unknown>;
}

export function selectWorkspaceToolPage<T extends WorkspaceRow>(
  workspaces: readonly T[],
  {
    projectId,
    offset = 0,
    limit = 50,
  }: { projectId?: string; offset?: number; limit?: number } = {},
) {
  const matching = workspaces
    .filter((row) => !projectId || projectId === row.projectId)
    .sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
  const page: T[] = [];
  let detailsOmitted: true | undefined;
  for (const workspace of matching.slice(offset, offset + limit)) {
    const nextOffset = offset + page.length + 1;
    const fits = (row: T) =>
      Buffer.byteLength(
        JSON.stringify({ workspaces: [...page, row], nextOffset, detailsOmitted: true }),
      ) <= PAGE_BYTES;
    if (fits(workspace)) {
      page.push(workspace);
    } else if (page.length) {
      break;
    } else {
      const compact = { ...workspace, title: workspace.title?.slice(0, 96) ?? null, metadata: {} };
      if (!fits(compact))
        throw Error(
          "One workspace record exceeds the inline limit. Narrow by project or workspace.",
        );
      page.push(compact);
      detailsOmitted = true;
    }
  }
  const nextOffset = offset + page.length;
  return {
    workspaces: page,
    ...(nextOffset < matching.length ? { nextOffset } : {}),
    ...(detailsOmitted ? { detailsOmitted } : {}),
  };
}
