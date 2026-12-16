import { createContext, useContext, type ReactNode } from "react";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";

type RewindComplete = (restoredComposerText: boolean) => void;

const RewindComposerRestoreContext = createContext<RewindComplete | null>(null);

// The timeline can remove the original message and remount its editor before
// the daemon responds. Publish to the initiating conversation's draft.
export function restoreRewoundPrompt(serverId: string, agentId: string, text: string): boolean {
  const draftKey = buildDraftStoreKey({ serverId, agentId });
  const store = useDraftStore.getState();
  store.flushDraftText(draftKey);
  const draft = useDraftStore.getState().drafts[draftKey];
  if (draft?.lifecycle === "active" && draft.input.text.trim() && draft.input.text !== text) {
    return false;
  }
  store.replaceDraftText({ draftKey, text });
  return true;
}

export function RewindComposerRestoreProvider({
  onRewindComplete,
  children,
}: {
  onRewindComplete: RewindComplete;
  children: ReactNode;
}) {
  return (
    <RewindComposerRestoreContext.Provider value={onRewindComplete}>
      {children}
    </RewindComposerRestoreContext.Provider>
  );
}

export function useRewindComposerRestore(): RewindComplete | null {
  return useContext(RewindComposerRestoreContext);
}
