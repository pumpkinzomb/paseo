import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { filesPanelRegistration } from "@/panels/files-panel";
import { WorkspaceRelocationRecoveryView } from "./workspace-relocation-recovery";

vi.mock("expo-crypto", () => ({ randomUUID: () => "relocation-request" }));
vi.mock("@/hooks/use-is-local-daemon", () => ({ useIsLocalDaemon: () => false }));
const mocks = vi.hoisted(() => ({
  origin: { reassignWorkspaceFolder: vi.fn() },
  useWorkspace: vi.fn(),
  useWorkspaceDirectory: vi.fn(),
  getSnapshot: vi.fn(),
  navigateToWorkspace: vi.fn(),
  hosts: vi.fn(),
}));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({ getSnapshot: mocks.getSnapshot }),
  useHostRuntimeClient: () => mocks.origin,
  isHostRuntimeConnected: (snapshot: { connectionStatus?: string } | null) =>
    snapshot?.connectionStatus === "online",
  useHostRuntimeConnectionStatuses: () =>
    new Map([
      ["book", "online"],
      ["mini", "online"],
      ["offline", "offline"],
    ]),
  useHosts: mocks.hosts,
}));
vi.mock("@/components/file-explorer-pane", () => ({
  FileExplorerPane: ({ workspaceFolderRecovery }: { workspaceFolderRecovery: React.ReactNode }) => (
    <section>ENOENT: working folder missing{workspaceFolderRecovery}</section>
  ),
}));
vi.mock("@/panels/pane-context", () => ({
  usePaneContext: () => ({
    serverId: "book",
    workspaceId: "source-room",
    target: { kind: "files" },
    openPreferredTarget: vi.fn(),
  }),
}));
vi.mock("@/panels/panel-registry", () => ({
  definePanel: (_: string, definition: { component: React.ComponentType }) => definition,
}));
vi.mock("@/panels/use-add-file-to-chat", () => ({
  useAddFileToChat: () => ({ canAddToChat: false }),
}));
vi.mock("@/stores/session-store", () => ({
  normalizeWorkspaceDescriptor: (workspace: unknown) => workspace,
  useSessionStore: Object.assign(() => true, { getState: () => ({}) }),
}));
vi.mock("@/stores/navigation-active-workspace-store", () => ({
  navigateToWorkspace: mocks.navigateToWorkspace,
}));
vi.mock("@/stores/session-store-hooks/selectors", () => ({ selectWorkspace: mocks.useWorkspace }));
vi.mock("@/stores/session-store-hooks", () => ({
  useWorkspace: mocks.useWorkspace,
  useWorkspaceDirectory: mocks.useWorkspaceDirectory,
}));
vi.mock("@/desktop/pick-directory", () => ({ pickDirectory: vi.fn() }));

const directory = "/Volumes/Trader Disk/project";
const plain = "/home/mini/independent";
const source = {
  serverId: "book",
  workspaceId: "source-room",
  projectKey: "remote:github.com/neko/trader",
  branch: "main",
};
const hosts = [
  { serverId: "book", label: "MacBook" },
  { serverId: "mini", label: "Mac mini" },
];
const checkout = {
  isGit: true,
  cwd: directory,
  repoRoot: directory,
  remoteUrl: "git@github.com:neko/trader.git",
  currentBranch: "main",
};

const readSource = () => source;

describe("right-panel recovery for a Git working folder", () => {
  let root: Root;
  let host: HTMLDivElement;
  const getCheckoutStatus = vi.fn();
  const listDirectory = vi.fn();
  const createWorkspace = vi.fn();
  const fetchWorkspaces = vi.fn();
  const getDirectorySuggestions = vi.fn();
  const onOpen = vi.fn();

  function render() {
    const mini = {
      getCheckoutStatus,
      listDirectory,
      createWorkspace,
      fetchWorkspaces,
      getDirectorySuggestions,
    } as unknown as DaemonClient;
    const getClient = vi.fn((id: string) => (id === "mini" ? mini : null));
    act(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <I18nextProvider i18n={i18n}>
            <WorkspaceRelocationRecoveryView
              oldFolder={directory}
              hosts={hosts}
              getClient={getClient}
              readSource={readSource}
              onOpen={onOpen}
            />
          </I18nextProvider>
        </QueryClientProvider>,
      ),
    );
    return getClient;
  }

  function button(label: string) {
    return [...host.querySelectorAll<HTMLElement>('[role="button"]')].find(
      (node) => (node.getAttribute("aria-label") ?? node.textContent) === label,
    );
  }
  async function click(label: string) {
    const element = await vi.waitFor(() => {
      const result = button(label);
      if (!result) throw new Error("Missing button: " + label);
      return result;
    });
    await act(async () => element.click());
  }
  async function chooseMini() {
    await click("Choose working folder again");
    await click("Mac mini");
  }

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await i18n.changeLanguage("en");
    getDirectorySuggestions.mockImplementation(async ({ query }: { query: string }) => ({
      entries: query === "~" ? [{ kind: "directory", path: plain }] : [],
      error: null,
    }));
    getCheckoutStatus.mockResolvedValue(checkout);
    fetchWorkspaces.mockResolvedValue({ entries: [], pageInfo: { hasMore: false } });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("mounts recovery on the missing local-only Git Files panel and opens the existing Mini room without reassigning the MacBook workspace", async () => {
    mocks.hosts.mockReturnValue([...hosts, { serverId: "offline", label: "Offline test host" }]);
    mocks.useWorkspaceDirectory.mockReturnValue(directory);
    mocks.useWorkspace.mockReturnValue({
      workspaceDirectory: directory,
      projectKind: "git",
      workspaceKind: "local_checkout",
      project: { projectKey: `host:book:${directory}`, checkout: { currentBranch: "main" } },
    });
    mocks.getSnapshot.mockImplementation((id: string) =>
      id === "mini"
        ? {
            connectionStatus: "online",
            client: {
              getCheckoutStatus,
              fetchWorkspaces,
              createWorkspace,
              getDirectorySuggestions,
            },
          }
        : null,
    );
    fetchWorkspaces.mockResolvedValue({
      entries: [{ id: "mini-room", workspaceDirectory: directory }],
      pageInfo: { hasMore: false },
    });
    const FilesPanel = filesPanelRegistration.component;
    act(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <I18nextProvider i18n={i18n}>
            <FilesPanel />
          </I18nextProvider>
        </QueryClientProvider>,
      ),
    );
    expect(host.textContent).toContain("ENOENT");
    await click("Choose working folder again");
    expect(button("Offline test host")).toBeUndefined();
    await click("Mac mini");
    await click("Check the previous path on this host");
    expect(host.textContent).toContain("exact previous path on branch main");
    expect(host.textContent).toContain("original workspace has no saved Git remote");
    expect(host.textContent).not.toContain("Git repository and branch checked.");
    expect(host.textContent).toContain("conversations stay where they are");
    expect(mocks.navigateToWorkspace).not.toHaveBeenCalled();
    await click("Open workspace here");
    expect(mocks.navigateToWorkspace).toHaveBeenCalledExactlyOnceWith({
      serverId: "mini",
      workspaceId: "mini-room",
    });
    expect(mocks.origin.reassignWorkspaceFolder).not.toHaveBeenCalled();
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it("checks the old path on the explicitly selected Mac mini and reuses an existing room only after confirmation", async () => {
    fetchWorkspaces.mockResolvedValue({
      entries: [{ id: "mini-room", workspaceDirectory: directory }],
      pageInfo: { hasMore: false },
    });
    const getClient = render();
    await chooseMini();
    await click("Check the previous path on this host");
    expect(host.textContent).toContain("Git repository and branch checked.");
    expect(host.textContent).toContain("conversations stay where they are");
    expect(getCheckoutStatus).toHaveBeenCalledExactlyOnceWith(directory);
    expect(fetchWorkspaces).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    await click("Open workspace here");
    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);
    expect(getClient.mock.calls.every(([id]) => id === "mini")).toBe(true);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("mini", { workspaceId: "mini-room" });
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it("does not provision when the selected host contains a different Git branch", async () => {
    getCheckoutStatus.mockResolvedValue({ ...checkout, currentBranch: "other" });
    render();
    await chooseMini();
    await click("Check the previous path on this host");
    expect(host.textContent).toContain("could not be verified as the original Git checkout");
    expect(button("Open workspace here")).toBeUndefined();
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it("allows selecting a separate non-Git folder without updating the original workspace", async () => {
    getCheckoutStatus.mockResolvedValue({ isGit: false });
    listDirectory.mockResolvedValue({ entries: [] });
    createWorkspace.mockResolvedValue({ error: null, workspace: { id: "new-mini-room" } });
    render();
    await chooseMini();
    await click("Open a separate non-Git folder");
    await click(plain);
    await click("Check this folder");
    expect(host.textContent).toContain("Verified non-Git folder.");
    expect(createWorkspace).not.toHaveBeenCalled();
    await click("Open workspace here");
    expect(listDirectory).toHaveBeenCalledWith(plain, ".");
    expect(createWorkspace).toHaveBeenCalledExactlyOnceWith({
      source: { kind: "directory", path: plain },
      idempotencyKey: "relocation-request",
    });
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("mini", {
      workspaceId: "new-mini-room",
      workspace: { id: "new-mini-room" },
    });
  });
});
