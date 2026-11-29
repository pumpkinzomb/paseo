import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { waitFor, within } from "@testing-library/dom";
import { expect, it, vi } from "vitest";
import type { PluginFile, PluginFileEvent, PluginFilePanelProps } from "@getpaseo/plugin/client";
import { i18n } from "@/i18n/i18next";
import { LiveWorkbookFilePanel } from "./live-workbook-panel";

const mocks = vi.hoisted(() => ({ invokePluginRpc: vi.fn() }));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: (select: (state: unknown) => unknown) =>
    select({ sessions: { test: { client: mocks } } }),
}));
vi.mock("@/components/retained-panel", () => ({ useRetainedPanelActive: () => true }));
vi.mock("@/hooks/use-app-visible", () => ({ useAppActivelyVisible: () => true }));

it("previews saved XLSX revisions in the same pane, keeps the sheet, and stops on close", async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  mocks.invokePluginRpc
    .mockReset()
    .mockImplementation(async (_plugin, _method, bytes: Uint8Array) => ({
      content: {
        kind: "workbook",
        renderer: "macos-quicklook",
        sheets: [
          { name: "Budget", html: "<table><tr><td>Budget</td></tr></table>" },
          { name: "Notes", html: `<table><tr><td>Saved revision ${bytes[0]}</td></tr></table>` },
        ],
      },
      missingResources: false,
    }));
  let listener: ((event: PluginFileEvent) => void) | undefined;
  const unwatch = vi.fn();
  let revision = 1;
  const file: PluginFile = {
    path: "/workspace/report.xlsx",
    name: "report.xlsx",
    size: 1,
    extension: "xlsx",
    modifiedAt: "2026-11-29T13:00:00.000Z",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    readText: async () => {
      throw Error("Not text");
    },
    url: async () => {
      throw Error("Unused");
    },
    writeText: async () => {
      throw Error("Read-only");
    },
    writeBytes: async () => {
      throw Error("Read-only");
    },
    readBytes: async () => new Uint8Array([revision]),
    watch(callback: (event: PluginFileEvent) => void) {
      listener = callback;
      return unwatch;
    },
  };
  const div = document.createElement("div");
  div.style.cssText = "height:700px;width:640px";
  document.body.append(div);
  const root = createRoot(div);
  try {
    act(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <LiveWorkbookFilePanel {...({ file, host: { id: "test" } } as PluginFilePanelProps)} />
        </QueryClientProvider>,
      ),
    );
    const ui = within(div);
    const notes = await ui.findByRole("button", { name: "Notes" });
    act(() => notes.click());
    await waitFor(() =>
      expect(decodeURIComponent(div.querySelector("iframe")?.getAttribute("src") ?? "")).toContain(
        "Saved revision 1",
      ),
    );
    revision = 2;
    act(() => listener?.({ type: "changed" }));
    revision = 3;
    act(() => listener?.({ type: "changed" }));
    await waitFor(() =>
      expect(decodeURIComponent(div.querySelector("iframe")?.getAttribute("src") ?? "")).toContain(
        "Saved revision 3",
      ),
    );
    expect(mocks.invokePluginRpc.mock.calls.map((args) => Array.from(args[2]))).toEqual([[1], [3]]);
    expect(div.querySelector("iframe")?.getAttribute("sandbox")).not.toContain("allow-scripts");
    act(() => listener?.({ type: "deleted" }));
    await ui.findByRole("alert");
    expect(div.querySelector("iframe")).toBeNull();
  } finally {
    act(() => root.unmount());
    div.remove();
    vi.unstubAllGlobals();
  }
  expect(unwatch).toHaveBeenCalledOnce();
});
