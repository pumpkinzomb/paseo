import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickDirectory } from "@/desktop/pick-directory";
import { useIsLocalDaemon } from "@/hooks/use-is-local-daemon";
import { i18n } from "@/i18n/i18next";
import { WorkspaceFolderRecovery } from "./workspace-folder-recovery";

vi.mock("@/desktop/pick-directory", () => ({ pickDirectory: vi.fn() }));
vi.mock("@/hooks/use-is-local-daemon", () => ({ useIsLocalDaemon: vi.fn() }));

describe("workspace working folder picker", () => {
  let root: Root;
  let host: HTMLDivElement;
  const reassign = vi.fn();
  const suggestions = vi.fn();

  function render(serverId: string, local: boolean) {
    vi.mocked(useIsLocalDaemon).mockImplementation((id) => local && id === serverId);
    act(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <I18nextProvider i18n={i18n}>
            <WorkspaceFolderRecovery
              client={
                {
                  reassignWorkspaceFolder: reassign,
                  getDirectorySuggestions: suggestions,
                } as unknown as DaemonClient
              }
              serverId={serverId}
              workspaceId="existing-workspace"
              workspaceRoot="/old"
            />
          </I18nextProvider>
        </QueryClientProvider>,
      ),
    );
  }

  function button(label: string) {
    const match = [...host.querySelectorAll<HTMLElement>('[role="button"]')].find(
      (node) => (node.getAttribute("aria-label") ?? node.textContent) === label,
    );
    if (!match) throw new Error("Missing button: " + label);
    return match;
  }

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await i18n.changeLanguage("en");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("uses the same native folder picker as workspace creation and cancels without saving", async () => {
    vi.mocked(pickDirectory).mockResolvedValueOnce(null).mockResolvedValueOnce("/new folder");
    render("book", true);
    await act(async () => button("Choose working folder again").click());
    expect(reassign).not.toHaveBeenCalled();
    await act(async () => button("Choose working folder again").click());
    expect(pickDirectory).toHaveBeenCalledWith(undefined, { createDirectory: false });
    expect(reassign).toHaveBeenCalledExactlyOnceWith("existing-workspace", "/old", "/new folder");
    expect(suggestions).not.toHaveBeenCalled();
  });

  it("browses folders on the workspace host without using the local dialog or typing a path", async () => {
    suggestions.mockImplementation(async ({ query }: { query: string }) => ({
      entries: query === "~" ? [{ kind: "directory", path: "/home/mini/work" }] : [],
      error: null,
    }));
    render("mini", false);
    await act(async () => button("Choose working folder again").click());
    await vi.waitFor(() => button("/home/mini/work"));
    await act(async () => button("/home/mini/work").click());
    expect(reassign).not.toHaveBeenCalled();
    await act(async () => button("Use this folder").click());
    expect(reassign).toHaveBeenCalledExactlyOnceWith(
      "existing-workspace",
      "/old",
      "/home/mini/work",
    );
    expect(pickDirectory).not.toHaveBeenCalled();
    expect(host.querySelector("input")).toBeNull();
  });
});
