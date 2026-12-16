// @vitest-environment jsdom
import { createElement } from "react";
import { renderHook, act, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useRewindAgentMutation } from "./use-rewind-agent-mutation";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import { restoreRewoundPrompt } from "./composer-restore";
import { shouldRestoreComposerForRewindMode } from "./rewind-mode";

describe("restoreRewoundPrompt", () => {
  const draftKey = buildDraftStoreKey({ serverId: "host", agentId: "source" });
  const text = "  질문 원문\n둘째 줄  ";
  const restore = () => restoreRewoundPrompt("host", "source", text);
  beforeEach(() => {
    useDraftStore.setState({ drafts: {}, textReplacementRequestByDraftKey: {} });
  });

  test("publishes the original prompt to a remounted editor in the source conversation", () => {
    const other = buildDraftStoreKey({ serverId: "other", agentId: "source" });
    useDraftStore.getState().editDraftText({ draftKey: other, text: "another draft" });
    expect(restore()).toBe(true);
    const state = useDraftStore.getState();
    expect(state.getDraftInput(draftKey)?.text).toBe(text);
    expect(state.textReplacementRequestByDraftKey[draftKey]).toBe(1);
    expect(state.getDraftInput(other)?.text).toBe("another draft");
  });

  test("republishes even when the draft already contains the same prompt", () => {
    useDraftStore.getState().editDraftText({ draftKey, text });
    expect(restore()).toBe(true);
    expect(useDraftStore.getState().textReplacementRequestByDraftKey[draftKey]).toBe(1);
  });

  test("respects a pending clear before restoring", () => {
    useDraftStore.getState().editDraftText({ draftKey, text: "stale" });
    useDraftStore.getState().stageDraftText({ draftKey, text: "  " });
    expect(restore()).toBe(true);
    expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(text);
  });

  test("preserves typing while the rewind is in flight", () => {
    useDraftStore.getState().stageDraftText({ draftKey, text: "keep this draft" });
    expect(restore()).toBe(false);
    expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe("keep this draft");
    expect(useDraftStore.getState().textReplacementRequestByDraftKey[draftKey]).toBeUndefined();
  });
});

describe("shouldRestoreComposerForRewindMode", () => {
  test("restores only conversation-mutating rewind modes", () => {
    expect(shouldRestoreComposerForRewindMode("conversation")).toBe(true);
    expect(shouldRestoreComposerForRewindMode("files")).toBe(false);
    expect(shouldRestoreComposerForRewindMode("both")).toBe(true);
  });
});

vi.mock("@/contexts/toast-context", () => ({ useToast: () => ({ error: vi.fn() }) }));
vi.mock("@/runtime/host-features", () => ({ hostSupportsFeature: () => true }));
vi.mock("@/runtime/host-runtime", () => ({ getHostRuntimeStore: vi.fn() }));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: { getState: () => ({ sessions: {} }) },
}));

test.each(["conversation", "both", "files"] as const)(
  "handles %s after the message unmounts",
  async (mode) => {
    const query = new QueryClient();
    const draftKey = buildDraftStoreKey({ serverId: "host", agentId: "unmounted" });
    useDraftStore.setState({ drafts: {}, textReplacementRequestByDraftKey: {} });
    let finish!: () => void;
    const response = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const rewindAgent = vi.fn(() => response);
    const { result, unmount } = renderHook(
      () =>
        useRewindAgentMutation({
          serverId: "host",
          agentId: "unmounted",
          messageId: "question",
          client: { rewindAgent } as unknown as DaemonClient,
        }),
      {
        wrapper: ({ children }) => createElement(QueryClientProvider, { client: query }, children),
      },
    );
    let request!: Promise<void>;
    act(() => {
      request = result.current.rewindAgent({ mode, rewoundText: "original prompt" });
    });
    await waitFor(() => expect(rewindAgent).toHaveBeenCalledWith("unmounted", "question", mode));
    unmount();
    expect(useDraftStore.getState().getDraftInput(draftKey)).toBeUndefined();
    finish();
    await request;
    expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(
      mode === "files" ? undefined : "original prompt",
    );
    query.clear();
  },
);
