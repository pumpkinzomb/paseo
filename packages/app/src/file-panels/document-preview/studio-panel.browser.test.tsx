import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { expect, it, vi } from "vitest";
import type { PluginFile, PluginFileEvent, PluginFilePanelProps } from "@getpaseo/plugin/client";
import type { StudioDocument } from "@getpaseo/plugin";
import { i18n } from "@/i18n/i18next";
import { StudioFilePanel } from "./studio-panel";

const mocks = vi.hoisted(() => ({
  invokePluginRpc: vi.fn(),
  openTab: vi.fn(),
  download: vi.fn(),
  setModified: vi.fn(),
}));
vi.mock("@/panels/pane-context", () => ({
  usePaneContext: () => ({ openTab: mocks.openTab }),
}));
vi.mock("@/hooks/use-file-download", () => ({
  useFileDownload: () => mocks.download,
}));
vi.mock("@/stores/session-store-hooks", () => ({
  useWorkspaceDirectory: () => "/workspace",
}));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: (select: (state: unknown) => unknown) =>
    select({ sessions: { test: { client: mocks } } }),
}));

const initial = { version: 1, revision: 1, title: "Test studio" } as const;

async function setup(
  doc: StudioDocument,
  test: (fixture: {
    ui: ReturnType<typeof within>;
    publish: (document: StudioDocument, notify?: boolean) => Promise<void>;
    input: (label: string, value: string) => void;
    click: (name: string) => Promise<void>;
  }) => Promise<void>,
) {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.invokePluginRpc.mockReset();
  mocks.openTab.mockReset();
  mocks.download.mockReset();
  mocks.setModified.mockReset();
  await i18n.changeLanguage("en");
  let listener: ((event: PluginFileEvent) => void) | undefined;
  const unwatch = vi.fn();
  let model = doc;
  const file: PluginFile = {
    path: "/workspace/Office Studio/Test.paseooffice",
    name: "Test.paseooffice",
    size: 10,
    extension: "paseooffice",
    modifiedAt: "2026-11-29T13:00:00.000Z",
    mimeType: "application/json",
    readText: async () => JSON.stringify(model),
    readBytes: async () => new TextEncoder().encode(JSON.stringify(model)),
    url: async () => {
      throw new Error("Unused");
    },
    writeText: async () => {
      throw new Error("RPC only");
    },
    writeBytes: async () => {
      throw new Error("RPC only");
    },
    watch(callback) {
      listener = callback;
      return unwatch;
    },
  };
  const div = document.createElement("div");
  div.style.cssText = "height:700px;width:640px";
  document.body.append(div);
  const root = createRoot(div);
  try {
    await act(async () =>
      root.render(
        <StudioFilePanel
          {...({
            file,
            host: { id: "test" },
            workspaceId: "workspace",
            tab: {
              setModified: mocks.setModified,
              state: undefined,
              setState: vi.fn(),
            },
          } as unknown as PluginFilePanelProps)}
        />,
      ),
    );
    const ui = within(div);
    await test({
      ui,
      async publish(document, notify = true) {
        model = document;
        if (notify) await act(async () => listener?.({ type: "changed" }));
      },
      input(label, value) {
        const field = ui.getByRole("textbox", { name: label });
        act(() => {
          fireEvent.input(field, { target: { value } });
        });
      },
      async click(name) {
        const button = ui.getByRole("button", { name }) as HTMLButtonElement;
        expect(button.disabled).toBe(false);
        await act(async () => fireEvent.click(button));
      },
    });
  } finally {
    act(() => root.unmount());
    div.remove();
    vi.unstubAllGlobals();
  }
  expect(unwatch).toHaveBeenCalledOnce();
}

it("jumps to the live workbook change without losing drafts when the selected sheet changes", async () => {
  await setup(
    {
      ...initial,
      content: {
        kind: "workbook",
        sheets: [
          { name: "Budget", cells: { A1: "start" } },
          { name: "Costs", cells: {} },
        ],
      },
    },
    async ({ ui, publish, input, click }) => {
      input("A1", "draft");
      expect(mocks.setModified).toHaveBeenLastCalledWith(true);
      await publish({
        ...initial,
        revision: 2,
        content: {
          kind: "workbook",
          sheets: [
            { name: "Budget", cells: { A1: "start" } },
            { name: "Costs", cells: { AA200: "live" } },
          ],
        },
        lastEdit: {
          actor: "agent",
          edit: { type: "cells", sheet: 1, cells: { AA200: "live" } },
        },
      });
      await ui.findByText("Updated by agent · Revision 2");
      expect((ui.getByRole("textbox", { name: "A1" }) as HTMLInputElement).value).toBe("draft");
      await click("Show agent change");
      expect(ui.getByRole("button", { name: "Cell AA200" }).textContent).toBe("live");
      await click("Budget");
      expect((ui.getByRole("textbox", { name: "A1" }) as HTMLInputElement).value).toBe("draft");
      await click("Discard draft");
      expect(mocks.setModified).toHaveBeenLastCalledWith(false);
      expect((ui.getByRole("textbox", { name: "A1" }) as HTMLInputElement).value).toBe("start");
      input("A1", "saved");
      const edit = { type: "cells", sheet: 0, cells: { A1: "saved" } };
      mocks.invokePluginRpc.mockResolvedValueOnce({
        ...initial,
        revision: 3,
        content: {
          kind: "workbook",
          sheets: [
            { name: "Budget", cells: { A1: "saved" } },
            { name: "Costs", cells: { AA200: "live" } },
          ],
        },
        lastEdit: { actor: "user", edit },
      });
      await click("Save");
      expect(mocks.invokePluginRpc.mock.calls[0][2]).toMatchObject({
        revision: 2,
        edit,
      });
      expect(ui.getByRole("button", { name: "Cell A1" }).textContent).toBe("saved");
    },
  );
});

it("reloads and preserves a paragraph draft when the server rejects a stale revision", async () => {
  await setup(
    { ...initial, content: { kind: "document", paragraphs: ["start"] } },
    async ({ ui, publish, input, click }) => {
      input("Paragraph 1", "my draft");
      await publish(
        {
          ...initial,
          revision: 2,
          content: { kind: "document", paragraphs: ["agent change"] },
          lastEdit: {
            actor: "agent",
            edit: { type: "paragraph", index: 0, text: "agent change" },
          },
        },
        false,
      );
      mocks.invokePluginRpc.mockRejectedValueOnce(new Error("stale")).mockResolvedValueOnce({
        ...initial,
        revision: 3,
        content: { kind: "document", paragraphs: ["my draft"] },
        lastEdit: {
          actor: "user",
          edit: { type: "paragraph", index: 0, text: "my draft" },
        },
      });
      await click("Save");
      await ui.findByRole("button", { name: "Replace with my edit" });
      expect(
        (
          ui.getByRole("textbox", {
            name: "Paragraph 1",
          }) as HTMLTextAreaElement
        ).value,
      ).toBe("my draft");
      expect(mocks.invokePluginRpc.mock.calls[0][2]).toMatchObject({
        revision: 1,
      });
      await click("Replace with my edit");
      await ui.findByText("Saved by you · Revision 3");
      expect(mocks.invokePluginRpc.mock.calls[1][2]).toMatchObject({
        revision: 2,
        edit: { type: "paragraph", index: 0, text: "my draft" },
      });
    },
  );
});

it("writes both slide fields through the shared RPC and exports the saved revision", async () => {
  await setup(
    {
      ...initial,
      originalPath: "examples/reference.pptx",
      content: {
        kind: "presentation",
        slides: [{ title: "One", body: "before" }],
      },
    },
    async ({ ui, input, click }) => {
      await click("Download reference original");
      expect(mocks.download).toHaveBeenCalledWith({
        fileName: "reference.pptx",
        path: "examples/reference.pptx",
      });
      await click("Open reference original");
      expect(mocks.openTab).toHaveBeenCalledWith({
        kind: "file",
        path: "examples/reference.pptx",
      });
      const edit = {
        type: "slide",
        index: 0,
        title: "New title",
        body: "New body",
      } as const;
      mocks.invokePluginRpc
        .mockResolvedValueOnce({
          ...initial,
          revision: 2,
          content: {
            kind: "presentation",
            slides: [{ title: "New title", body: "New body" }],
          },
          lastEdit: { actor: "user", edit },
        })
        .mockResolvedValueOnce({ path: "/workspace/Office Studio/Test.pptx" });
      input("Title", "New title");
      input("Body", "New body");
      await click("Save");
      await ui.findByText("Saved by you · Revision 2");
      expect(mocks.invokePluginRpc.mock.calls[0]).toEqual([
        "document-preview",
        "studio.apply",
        {
          workspaceId: "workspace",
          path: "/workspace/Office Studio/Test.paseooffice",
          revision: 1,
          edit,
        },
      ]);
      await waitFor(() =>
        expect(
          ui.getByRole("button", { name: "Export PPTX" }).getAttribute("aria-disabled"),
        ).not.toBe("true"),
      );
      await click("Export PPTX");
      await ui.findByText(/Exported file:.*Test.pptx/);
      await click("Download exported file");
      expect(mocks.download).toHaveBeenCalledWith({
        fileName: "Test.pptx",
        path: "Office Studio/Test.pptx",
      });
      await click("Open exported file");
      expect(mocks.openTab).toHaveBeenCalledWith({
        kind: "file",
        path: "/workspace/Office Studio/Test.pptx",
      });
      expect(mocks.invokePluginRpc.mock.calls[1][1]).toBe("studio.export");
      expect(mocks.invokePluginRpc.mock.calls[1][2]).toMatchObject({
        revision: 2,
      });
    },
  );
});

it("shows recalculated formula cells after an AI change and sends a real formula from the input", async () => {
  const workbook = (input: number, formula = "=SUM(A1:A2)"): StudioDocument["content"] => ({
    kind: "workbook",
    sheets: [{ name: "Budget", cells: { A1: input, A2: 6, B1: { formula } } }],
  });
  await setup({ ...initial, content: workbook(4) }, async ({ ui, publish, input, click }) => {
    await waitFor(() => expect(ui.getByRole("button", { name: "Cell B1" }).textContent).toBe("10"));
    await publish({
      ...initial,
      revision: 2,
      content: workbook(10),
      lastEdit: { actor: "agent", edit: { type: "cells", sheet: 0, cells: { A1: 10 } } },
    });
    await waitFor(() => expect(ui.getByRole("button", { name: "Cell B1" }).textContent).toBe("16"));
    await click("Cell B1");
    expect((ui.getByRole("textbox", { name: "B1" }) as HTMLInputElement).value).toBe("=SUM(A1:A2)");
    input("B1", "=UNKNOWN(A1)");
    expect(ui.getByRole("alert").textContent).toContain("Use a cell reference");
    expect((ui.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    input("B1", "=AVERAGE(A1:A2)");
    const edit = { type: "cells", sheet: 0, cells: { B1: { formula: "=AVERAGE(A1:A2)" } } };
    mocks.invokePluginRpc.mockResolvedValueOnce({
      ...initial,
      revision: 3,
      content: workbook(10, "=AVERAGE(A1:A2)"),
      lastEdit: { actor: "user", edit },
    });
    await click("Save");
    expect(mocks.invokePluginRpc.mock.calls[0]?.[2]).toMatchObject({ revision: 2, edit });
    await waitFor(() => expect(ui.getByRole("button", { name: "Cell B1" }).textContent).toBe("8"));
  });
});
