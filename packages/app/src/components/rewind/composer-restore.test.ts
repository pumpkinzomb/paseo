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
import type { AttachmentMetadata } from "@/attachments/types";
import type { UploadedFileAttachment } from "@getpaseo/protocol/messages";
import { splitComposerAttachmentsForSubmit } from "@/composer/attachments/submit";
import { composeRewoundAttachments } from "./composer-restore";
import { shouldRestoreComposerForRewindMode } from "./rewind-mode";

describe("restoreRewoundPrompt", () => {
  const draftKey = buildDraftStoreKey({ serverId: "host", agentId: "source" });
  const text = "  질문 원문\n둘째 줄  ";
  const restore = () => restoreRewoundPrompt("host", "source", text);
  beforeEach(() => {
    useDraftStore.setState({
      drafts: {},
      textReplacementRequestByDraftKey: {},
    });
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

vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ error: vi.fn() }),
}));
vi.mock("@/runtime/host-features", () => ({ hostSupportsFeature: () => true }));
vi.mock("@/runtime/host-runtime", () => ({ getHostRuntimeStore: vi.fn() }));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: { getState: () => ({ sessions: {} }) },
}));

test.each(["conversation", "both", "files"] as const)(
  "handles %s after the message unmounts",
  async (mode) => {
    const query = new QueryClient();
    const draftKey = buildDraftStoreKey({
      serverId: "host",
      agentId: "unmounted",
    });
    useDraftStore.setState({
      drafts: {},
      textReplacementRequestByDraftKey: {},
    });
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
      request = result.current.rewindAgent({
        mode,
        rewoundText: "original prompt",
      });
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

const image: AttachmentMetadata = {
  id: "image-1",
  mimeType: "image/png",
  storageType: "web-indexeddb",
  storageKey: "image-1",
  fileName: "screenshot.png",
  createdAt: 1,
};
const file: UploadedFileAttachment = {
  type: "uploaded_file",
  id: "file-1",
  fileName: "notes.txt",
  mimeType: "text/plain",
  size: 5,
  path: "/uploads/notes.txt",
};

describe("composeRewoundAttachments", () => {
  test("restores images and uploaded files ready for resubmission", () => {
    const restored = composeRewoundAttachments({
      text: "Review these",
      images: [image],
      attachments: [file],
    });
    expect(restored).toEqual([
      { kind: "image", metadata: image },
      { kind: "file", attachment: file },
    ]);
    expect(splitComposerAttachmentsForSubmit(restored)).toEqual({
      images: [image],
      attachments: [file],
    });
  });

  test("keeps a workspace file reference when resubmitting", () => {
    const reference = {
      type: "text",
      mimeType: "text/plain",
      title: "index.ts",
      text: "Workspace file: src/index.ts",
    } as const;
    const restored = composeRewoundAttachments({
      text: "",
      attachments: [reference],
    });
    expect(splitComposerAttachmentsForSubmit(restored).attachments).toEqual([reference]);
  });

  test("restores an image-only message", () => {
    expect(
      composeRewoundAttachments({
        text: "",
        images: [image],
      }),
    ).toEqual([{ kind: "image", metadata: image }]);
  });

  test("keeps text-only messages free of attachments", () => {
    expect(
      composeRewoundAttachments({
        text: "hello",
      }),
    ).toEqual([]);
  });
});

test("rewind restores files to the original draft and preserves them during a second rewind", () => {
  const draftKey = buildDraftStoreKey({ serverId: "host", agentId: "files" });
  const attachments = composeRewoundAttachments({ text: "", attachments: [file], images: [image] });
  expect(restoreRewoundPrompt("host", "files", "", attachments)).toBe(true);
  expect(restoreRewoundPrompt("host", "files", "other")).toBe(false);
  expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({ text: "", attachments });
});
