import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import { useCallback, useMemo } from "react";
import { createWorkspaceFileAttachment } from "@/attachments/workspace-file";
import { resolveFocusedChatTarget } from "@/composer/focused-chat-target";
import { useDraftStore } from "@/stores/draft-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { composeFilesWorkTarget, type FilesWorkTarget } from "@/file-explorer/files-work-target";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";

export function useAddFileToChat(input: { serverId: string; workspaceId?: string | null }) {
  const workspaceKey = input.workspaceId
    ? buildWorkspaceTabPersistenceKey({ serverId: input.serverId, workspaceId: input.workspaceId })
    : null;
  const layout = useWorkspaceLayoutStore((state) =>
    workspaceKey ? state.layoutByWorkspace[workspaceKey] : undefined,
  );
  const focusedChat = useMemo(
    () => resolveFocusedChatTarget({ serverId: input.serverId, layout }),
    [input.serverId, layout],
  );
  const addFile = useCallback(
    async (filePath: string) => {
      if (!focusedChat || !workspaceKey) {
        return;
      }
      await useDraftStore.getState().attachWorkspaceFile({
        draftKey: focusedChat.draftKey,
        attachment: createWorkspaceFileAttachment({ path: filePath }),
      });
      revealWorkspaceTab(workspaceKey, focusedChat.tabId);
    },
    [focusedChat, workspaceKey],
  );
  const prepareFolderTask = useCallback(
    (target: FilesWorkTarget, mode: "read" | "edit") => {
      if (!workspaceKey) return false;
      // Read live focus after the destination lookup and don't redirect a draft
      // to another Lead if the user switched chats during the lookup.
      const current = resolveFocusedChatTarget({
        serverId: input.serverId,
        layout: useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey],
      });
      if (!focusedChat || current?.draftKey !== focusedChat.draftKey) return false;
      const draftKey = focusedChat.draftKey;
      const store = useDraftStore.getState();
      store.flushDraftText(draftKey);
      const draft = store.getDraftInput(draftKey);
      if (draft?.attachments.length) return false;
      const text = composeFilesWorkTarget(draft?.text ?? "", target, mode);
      if (text === null) return false;
      store.replaceDraftText({ draftKey, text });
      revealWorkspaceTab(workspaceKey, focusedChat.tabId);
      return true;
    },
    [focusedChat, input.serverId, workspaceKey],
  );
  return { addFile, prepareFolderTask, canAddToChat: focusedChat !== null };
}
