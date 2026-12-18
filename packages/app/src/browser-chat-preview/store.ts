import { create } from "zustand";
import { useBrowserStore } from "@/desktop/browser/store";

export interface ChatBrowserPreview {
  workspaceKey: string;
  agentId: string;
  browserId: string;
  screenshotDataUrl: string | null;
  title?: string;
  hostname?: string;
  pending?: boolean;
  closed?: boolean;
}

const MAX_PREVIEWS = 16;
const MAX_DATA_URL_BYTES = 524_288;
const entries = create<{ previews: ChatBrowserPreview[] }>(() => ({
  previews: [],
}));

export function useChatBrowserPreview(workspaceKey: string, agentId: string, browserId: string) {
  return entries((state) =>
    state.previews.find(
      (entry) =>
        entry.workspaceKey === workspaceKey &&
        entry.agentId === agentId &&
        entry.browserId === browserId,
    ),
  );
}

export function publishChatBrowserPreview(entry: ChatBrowserPreview): void {
  if (
    entry.screenshotDataUrl &&
    (entry.screenshotDataUrl.length > MAX_DATA_URL_BYTES ||
      !/^data:image\/(?:png|jpeg|webp);base64,/.test(entry.screenshotDataUrl))
  )
    return;
  entries.setState(({ previews }) => ({
    previews: [
      entry,
      ...previews
        .filter(
          (existing) =>
            existing.workspaceKey !== entry.workspaceKey ||
            existing.agentId !== entry.agentId ||
            existing.browserId !== entry.browserId,
        )
        .slice(0, MAX_PREVIEWS - 1),
    ],
  }));
}

export function removeChatBrowserPreview(workspaceKey: string, browserId: string): void {
  entries.setState(({ previews }) => ({
    previews: previews.map((entry) =>
      entry.workspaceKey === workspaceKey && entry.browserId === browserId && !entry.closed
        ? { ...entry, screenshotDataUrl: null, pending: false, closed: true }
        : entry,
    ),
  }));
}

// Both native and app tab closes remove the browser record here.
useBrowserStore.subscribe((next, previous) => {
  for (const entry of entries.getState().previews) {
    if (previous.browsersById[entry.browserId] && !next.browsersById[entry.browserId]) {
      removeChatBrowserPreview(entry.workspaceKey, entry.browserId);
    }
  }
});
