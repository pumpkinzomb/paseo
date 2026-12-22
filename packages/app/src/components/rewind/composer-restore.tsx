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
): boolean {
  const draftKey = buildDraftStoreKey({ serverId, agentId });
  const store = useDraftStore.getState();
  store.flushDraftText(draftKey);
  const draft = useDraftStore.getState().drafts[draftKey];
  if (draft?.lifecycle === "active" && draft.input.attachments.length) return false;
  if (draft?.lifecycle === "active" && draft.input.text.trim() && draft.input.text !== text) {
    return false;
  }
  if (
    attachments.length &&
    !store.restoreDraftInputIfEmpty({ draftKey, draft: { text, attachments } })
  )
    return false;
  store.replaceDraftText({ draftKey, text });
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
