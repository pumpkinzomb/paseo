import type { WorkspaceFileSearchEntry } from "@/command-center/workspace-file-search-model";

const EXPLICIT_WEB = /^(?:https?:\/\/|\/\/)/i;
const LOCAL_WEB = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:.]+\])(?::\d+)?(?:[/?#]|$)/i;
const BARE_WEB = /^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z\d-]{2,63}(?::\d+)?(?:[/?#]|$)/i;

const EXPLORER_SHORTCUT_IDS = ["terminal", "files", "changes", "browser", "avatar"] as const;

/** Keep this landing intentionally small while respecting host/runtime availability. */
export function selectExplorerNewTabShortcuts<Item extends { id: string }>(
  items: readonly Item[],
): Item[] {
  return EXPLORER_SHORTCUT_IDS.flatMap((id) => {
    const item = items.find((candidate) => candidate.id === id);
    return item ? [item] : [];
  });
}

export type ExplorerLaunchInput = { url: string | null; searchQuery: string };

/** Paths and dotted file names still search files; a clear web address avoids a filesystem query. */
export function resolveExplorerLaunchInput(
  raw: string,
  browserAvailable: boolean,
): ExplorerLaunchInput {
  const input = raw.trim();
  if (!input || !browserAvailable || /[\s\\]/.test(input)) {
    return { url: null, searchQuery: input };
  }
  const explicit = EXPLICIT_WEB.test(input);
  const local = LOCAL_WEB.test(input);
  const bare = BARE_WEB.test(input);
  if (!explicit && !local && !bare) return { url: null, searchQuery: input };

  try {
    const prefix = explicit
      ? input.startsWith("//")
        ? "https:"
        : ""
      : local
        ? "http://"
        : "https://";
    const parsed = new URL(prefix + input);
    if (!parsed.hostname || parsed.username || parsed.password) {
      return { url: null, searchQuery: input };
    }
    return { url: parsed.href, searchQuery: explicit || local ? "" : input };
  } catch {
    return { url: null, searchQuery: input };
  }
}

/** Enter prefers an exact matching file over an ambiguous bare website address. */
export function selectExplorerLaunchResult(
  input: ExplorerLaunchInput,
  entries: readonly WorkspaceFileSearchEntry[],
) {
  const query = input.searchQuery.toLowerCase();
  const matchingFile = query
    ? entries.find(
        (entry) => entry.path.toLowerCase() === query || entry.name.toLowerCase() === query,
      )
    : undefined;
  if (matchingFile) return { kind: "file" as const, path: matchingFile.path };
  if (input.url) return { kind: "browser" as const, url: input.url };
  const firstFile = entries[0];
  return firstFile ? { kind: "file" as const, path: firstFile.path } : null;
}
