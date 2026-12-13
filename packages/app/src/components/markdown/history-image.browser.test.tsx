import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import type { FileReadResult } from "@getpaseo/client/internal/daemon-client";
import { useMarkdownSource, type MarkdownImageContext } from "./images";

const { persist } = vi.hoisted(() => ({
  // Simulate a desktop file bridge that never finishes a write.
  persist: vi.fn(() => new Promise<never>(() => {})),
}));
vi.mock("@/attachments/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/attachments/service")>()),
  persistAttachmentFromBytes: persist,
  resolveAttachmentPreviewUrl: vi.fn(),
  releaseAttachmentPreviewUrl: vi.fn(),
}));

const path = "/daemon/paseo-home/.paseo-task-artifacts/room/paseo-attachments/old.png";
const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  ),
  (ch) => ch.charCodeAt(0),
);
const message = "Saved reply\n\n![Browser capture](file://" + path + ")";

function ExistingMessage({ client }: { client?: MarkdownImageContext["client"] }) {
  const { markdown, imageSources } = useMarkdownSource(message, {
    workspaceRoot: "/project",
    serverId: "local-server",
    client,
  });
  // Same decoded URL passed to the production Markdown engine.
  const preview = Object.keys(imageSources).find((url) => markdown.includes(url));
  return preview ? <img alt="Browser capture" src={preview} /> : null;
}

function makeReadClient(
  readFile: (cwd: string, filePath: string) => Promise<FileReadResult>,
): NonNullable<MarkdownImageContext["client"]> {
  return {
    readFile,
    async readFileConditional(cwd, filePath) {
      return { status: "modified", ...(await readFile(cwd, filePath)) };
    },
  };
}

it("reopens an existing session screenshot even if the native attachment bridge hangs", async () => {
  vi.stubGlobal("React", React);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const readFile = vi.fn(
    async (_cwd: string, _path: string): Promise<FileReadResult> => ({
      kind: "image",
      path,
      mime: "image/png",
      size: png.byteLength,
      bytes: png,
      modifiedAt: "2026-12-04T10:00:32.620Z",
    }),
  );
  const client = makeReadClient(readFile);
  const show = (node: React.ReactNode) =>
    act(() => root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>));
  const imageLoaded = () => expect.poll(() => container.querySelector("img")?.naturalWidth).toBe(1);
  try {
    show(<ExistingMessage />);
    expect(readFile).not.toHaveBeenCalled();
    show(<ExistingMessage client={client} />);
    await imageLoaded();
    const previous = container.querySelector("img")!.src;
    expect(previous).toMatch(/^blob:/);
    expect(readFile).toHaveBeenCalledWith("/", path);
    expect(new Uint8Array(await (await fetch(previous)).arrayBuffer())).toEqual(png);
    show(null);
    expect(revoke).toHaveBeenCalledWith(previous);
    queryClient.clear();
    show(<ExistingMessage client={client} />);
    await imageLoaded();
    expect(container.querySelector("img")!.src).not.toBe(previous);
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(persist).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    container.remove();
    queryClient.clear();
    revoke.mockRestore();
    vi.unstubAllGlobals();
  }
});
