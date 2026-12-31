import type { AttachmentMetadata, UserComposerAttachment } from "@/attachments/types";
import type { UserMessageItem } from "@/types/stream";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";

type RewoundMessage = Pick<UserMessageItem, "text" | "attachments"> & {
  images?: AttachmentMetadata[];
};

export function composeRewoundAttachments(message: RewoundMessage): UserComposerAttachment[] {
  const attachments: UserComposerAttachment[] = (message.images ?? []).map((metadata) => ({
    kind: "image",
    metadata,
  }));
  for (const attachment of message.attachments ?? []) {
    if (attachment.type === "uploaded_file") {
      attachments.push({ kind: "file", attachment });
    } else {
      attachments.push({ kind: "agent_attachment", attachment });
    }
  }
  return attachments;
}

interface RewindComplete {
  onRewindComplete: (restoredComposerText: boolean) => void;
  hasAttachments: () => boolean;
}

const RewindComposerRestoreContext = createContext<RewindComplete | null>(null);

// The timeline can remove the original message and remount its editor before
// the daemon responds. Publish to the initiating conversation's draft.
export function restoreRewoundPrompt(
  serverId: string,
  agentId: string,
  text: string,
  attachments: UserComposerAttachment[] = [],
  trayOccupied = false,
): boolean {
  const draftKey = buildDraftStoreKey({ serverId, agentId });
  const store = useDraftStore.getState();
  store.flushDraftText(draftKey);
  const draft = useDraftStore.getState().drafts[draftKey];
  const active = draft?.lifecycle === "active" ? draft.input : undefined;
  const current = active?.text ?? "";
  // The tray can contain an upload not yet reflected in the persisted draft.
  // Protect that upload without suppressing the independent text restore.
  const restoreFiles = attachments.length > 0 && !trayOccupied && !active?.attachments.length;
  if (!text && !restoreFiles) return false;
  let merged = current;
  if (text && !current.trim()) merged = text;
  else if (text && current !== text && !current.startsWith(text + "\n\n")) {
    merged = text + "\n\n" + current;
  }
  if (restoreFiles) store.saveDraftInput({ draftKey, draft: { text: merged, attachments } });
  store.replaceDraftText({ draftKey, text: merged });
  return true;
}

export function RewindComposerRestoreProvider({
  onRewindComplete,
  hasAttachments,
  children,
}: RewindComplete & {
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({ onRewindComplete, hasAttachments }),
    [onRewindComplete, hasAttachments],
  );
  return (
    <RewindComposerRestoreContext.Provider value={value}>
      {children}
    </RewindComposerRestoreContext.Provider>
  );
}

export function useRewindComposerRestore(): RewindComplete | null {
  return useContext(RewindComposerRestoreContext);
}
