// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ImageAttachment } from "@/composer/types";
import { filesToImageAttachments } from "@/utils/image-attachments-from-files";
import { usePasteEffect } from "./paste-image";

vi.mock("@/utils/image-attachments-from-files", async (load) => ({
  ...(await load<typeof import("@/utils/image-attachments-from-files")>()),
  filesToImageAttachments: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function pasteImage(input: HTMLElement): Event {
  const event = new Event("paste", { cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      files: [new File(["fixture"], "screenshot.png", { type: "image/png" })],
      getData: () => "",
    },
  });
  input.dispatchEvent(event);
  return event;
}

function beginPaste(beginImagePaste?: () => {signal: AbortSignal; finish(): void}) {
  const textarea = document.createElement("textarea");
  const onAddImages = vi.fn();
  const onPasteError = vi.fn();
  const initialProps = {
    textarea,
    serverId: "host-a",
    agentId: "agent-a",
    disabled: false,
    isDictating: false,
    isRealtimeVoiceForCurrentAgent: false,
    onAddImages,
    onPasteError,
    beginImagePaste,
  };
  const image: ImageAttachment = {
    id: "image",
    fileName: "screenshot.png",
    mimeType: "image/png",
    byteSize: 7,
    createdAt: 123,
    storageType: "web-indexeddb",
    storageKey: "image",
  };
  let finish!: (images: ImageAttachment[]) => void;
  vi.mocked(filesToImageAttachments).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const { rerender, unmount } = renderHook(usePasteEffect, { initialProps });
  expect(pasteImage(textarea).defaultPrevented).toBe(true);
  return {
    initialProps,
    rerender,
    unmount,
    image,
    complete: async () => {
      await waitFor(() => expect(finish).toBeTypeOf("function"));
      await act(async () => finish([image]));
    },
  };
}

it("keeps the staged screenshot across a same-draft rerender and textarea replacement", async () => {
  const { initialProps, rerender, image, complete } = beginPaste();
  await waitFor(() => expect(filesToImageAttachments).toHaveBeenCalledTimes(1));
  const onAddImages = vi.fn();
  const textarea = document.createElement("textarea");
  rerender({ ...initialProps, onAddImages, disabled: true, textarea });

  expect(pasteImage(initialProps.textarea).defaultPrevented).toBe(false);
  expect(pasteImage(textarea).defaultPrevented).toBe(false);
  await complete();

  expect(initialProps.onAddImages).not.toHaveBeenCalled();
  expect(onAddImages).toHaveBeenCalledExactlyOnceWith([image]);
  expect(initialProps.onPasteError).not.toHaveBeenCalled();
});

it.each(["switch agent", "switch host", "close composer"] as const)(
  "does not attach a screenshot from the previous draft after %s",
  async (change) => {
    const { initialProps, rerender, unmount, complete } = beginPaste();
    await waitFor(() => expect(filesToImageAttachments).toHaveBeenCalledTimes(1));
    const onAddImages = vi.fn();
    if (change === "close composer") unmount();
    else
      rerender({
        ...initialProps,
        onAddImages,
        ...(change === "switch agent" ? { agentId: "agent-b" } : { serverId: "host-b" }),
      });

    await complete();

    expect(initialProps.onAddImages).not.toHaveBeenCalled();
    expect(onAddImages).not.toHaveBeenCalled();
    expect(initialProps.onPasteError).not.toHaveBeenCalled();
  },
);

it("reads both consecutive clipboard images in the same open draft while the first is saving", async () => {
  const { initialProps, rerender, image, complete } = beginPaste();
  await waitFor(() => expect(filesToImageAttachments).toHaveBeenCalledTimes(1));
  const second = { ...image, id: "second", storageKey: "second" };
  vi.mocked(filesToImageAttachments).mockResolvedValueOnce([second]);
  rerender({ ...initialProps, onPasteError: vi.fn() });

  expect(pasteImage(initialProps.textarea).defaultPrevented).toBe(true);
  await waitFor(() => expect(initialProps.onAddImages).toHaveBeenCalledWith([second]));
  await complete();
  expect(initialProps.onAddImages.mock.calls).toEqual([[[second]], [[image]]]);
});

it("discards the in-flight screenshot if the user cancels its attachment pill", async () => {
  const controller = new AbortController();
  const finish = vi.fn();
  const {initialProps, complete} = beginPaste(() => ({signal: controller.signal, finish}));
  await waitFor(() => expect(filesToImageAttachments).toHaveBeenCalledTimes(1));
  controller.abort();
  await complete();
  expect(initialProps.onAddImages).not.toHaveBeenCalled();
  expect(initialProps.onPasteError).not.toHaveBeenCalled();
  expect(finish).toHaveBeenCalledTimes(1);
});
