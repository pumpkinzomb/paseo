import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickDirectory } from "@/desktop/pick-directory";
import { i18n } from "@/i18n/i18next";
import { filesPanelRegistration } from "@/panels/files-panel";
import { useFilesFolderConnections } from "./files-folder-connections";
import { WorkspaceRelocationRecoveryView } from "./workspace-relocation-recovery";

vi.mock("expo-crypto", () => ({ randomUUID: () => "relocation-request" }));
vi.mock("@/hooks/use-is-local-daemon", () => ({ useIsLocalDaemon: () => mocks.isLocal() }));
const mocks = vi.hoisted(() => ({
  isLocal: vi.fn(),
  origin: { reassignWorkspaceFolder: vi.fn() },
  useWorkspace: vi.fn(),
  useWorkspaceDirectory: vi.fn(),
  getSnapshot: vi.fn(),
  navigateToWorkspace: vi.fn(),
  hosts: vi.fn(),
  prepareFolderTask: vi.fn(),
  canAddToChat: vi.fn(),
  paneRoom: vi.fn(),
}));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({ getSnapshot: mocks.getSnapshot }),
  useHostRuntimeClient: (id: string) =>
    id === "book" ? mocks.origin : (mocks.getSnapshot(id)?.client ?? null),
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
  FileExplorerPane: ({
    serverId,
    workspaceRoot,
    workspaceFolderRecovery,
    onOpenFile,
  }: {
    serverId: string;
    workspaceRoot: string;
    workspaceFolderRecovery: React.ReactNode;
    onOpenFile: (path: string) => void;
  }) => {
    const open = useCallback(() => onOpenFile("README.md"), [onOpenFile]);
    return serverId === "book" ? (
      <section>{workspaceFolderRecovery ?? "ENOENT: working folder missing"}</section>
    ) : (
      <section>
        Files from {serverId}:{workspaceRoot}
        <button type="button" role="button" onClick={open}>
          README.md
        </button>
      </section>
    );
  },
}));
vi.mock("@/panels/file-panel", () => ({
  LazyFilePane: ({
    serverId,
    workspaceRoot,
    location,
  }: {
    serverId: string;
    workspaceRoot: string;
    location: { path: string };
  }) => (
    <section>
      Preview from {serverId}:{workspaceRoot}/{location.path}
    </section>
  ),
}));
vi.mock("@/git/diff-pane", () => ({
  ChangesSurface: ({
    workspace: { serverId, workspaceId },
    cwd,
  }: {
    workspace: { serverId: string; workspaceId?: string };
    cwd: string;
  }) => (
    <section>
      Git target: {serverId}:{cwd}:{workspaceId}
    </section>
  ),
}));
vi.mock("@/panels/pane-context", () => ({
  usePaneContext: () => ({
    workspace: { serverId: "book", workspaceId: mocks.paneRoom() },
    target: { kind: "files" },
    openPreferredTarget: vi.fn(),
  }),
}));
vi.mock("@/panels/panel-registry", () => ({
  definePanel: (_: string, definition: { component: React.ComponentType }) => definition,
}));
vi.mock("@/panels/use-add-file-to-chat", () => ({
  useAddFileToChat: () => ({
    canAddToChat: mocks.canAddToChat(),
    prepareFolderTask: mocks.prepareFolderTask,
  }),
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
  directory,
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
  const onConnectFiles = vi.fn();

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
              onConnectFiles={onConnectFiles}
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
    mocks.isLocal.mockReturnValue(false);
    mocks.canAddToChat.mockReturnValue(false);
    mocks.prepareFolderTask.mockReturnValue(true);
    await i18n.changeLanguage("en");
    await useFilesFolderConnections.persist.rehydrate();
    useFilesFolderConnections.setState({ connections: {}, folders: {} });
    mocks.paneRoom.mockReturnValue("source-room");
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

  it("keeps the MacBook room and browses and previews the same verified Git path on Mini", async () => {
    mocks.canAddToChat.mockReturnValue(true);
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
      entries: [
        { id: "mini-room", projectId: "mini-project", workspaceDirectory: directory },
        { id: "another-agent-room", projectId: "another-project", workspaceDirectory: plain },
      ],
      pageInfo: { hasMore: false },
    });
    const FilesPanel = filesPanelRegistration.component;
    const queryClient = new QueryClient();
    const mountFiles = () =>
      act(() =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <I18nextProvider i18n={i18n}>
              <FilesPanel />
            </I18nextProvider>
          </QueryClientProvider>,
        ),
      );
    mountFiles();
    expect(host.textContent).not.toContain("ENOENT");
    await click("Choose working folder again");
    expect(button("Offline test host")).toBeUndefined();
    await click("Mac mini");
    await click("Check the previous path on this host");
    expect(getCheckoutStatus).not.toHaveBeenCalled();
    expect(mocks.navigateToWorkspace).not.toHaveBeenCalled();
    expect(host.textContent).toContain(`Files from mini:${directory}`);
    await click("README.md");
    expect(host.textContent).toContain(`Preview from mini:${directory}/README.md`);
    await click("Back");
    expect(host.textContent).toContain(`Files from mini:${directory}`);
    await vi.waitFor(async () => {
      const saved = await useFilesFolderConnections.persist
        .getOptions()
        .storage?.getItem("neko-files-folder-connections");
      expect(Object.values(saved?.state.connections ?? {})).toEqual([
        { serverId: "mini", directory, label: "Mac mini" },
      ]);
    });
    act(() => root.render(null));
    mocks.paneRoom.mockReturnValue("another-room");
    mountFiles();
    expect(host.textContent).not.toContain("ENOENT");
    mocks.paneRoom.mockReturnValue("source-room");
    mountFiles();
    expect(host.textContent).toContain(`Files from mini:${directory}`);
    await click("Original folder");
    expect(host.textContent).not.toContain("ENOENT");
    await click("Connect Files tab");
    await click("Mac mini");
    await click(plain);
    await click("Use this folder");
    expect(host.textContent).toContain(`Files from mini:${plain}`);
    await click("Ask Lead to edit");
    await vi.waitFor(() =>
      expect(mocks.prepareFolderTask).toHaveBeenCalledWith(
        { serverId: "mini", projectId: "another-project", workspaceId: "another-agent-room" },
        "edit",
      ),
    );
    await click("Changes");
    await vi.waitFor(() =>
      expect(host.textContent).toContain(`Git target: mini:${plain}:another-agent-room`),
    );
    const earlier = Array.from(host.querySelectorAll("button")).find(
      (element) => element.getAttribute("aria-label") === `Mac mini: ${directory}`,
    );
    if (!earlier) throw Error("First connected folder was not retained");
    await act(async () => earlier.click());
    expect(host.textContent).toContain(`Files from mini:${directory}`);
    await click("Disconnect");
    expect(mocks.navigateToWorkspace).not.toHaveBeenCalled();
    expect(fetchWorkspaces).toHaveBeenCalledTimes(2);
    expect(mocks.origin.reassignWorkspaceFolder).not.toHaveBeenCalled();
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it("connects a remote folder at selection without checking Git or starting work", async () => {
    render();
    await chooseMini();
    await click(plain);
    await click("Use this folder");
    expect(onConnectFiles).toHaveBeenCalledExactlyOnceWith({
      serverId: "mini",
      directory: plain,
      label: "Mac mini",
    });
    expect(getCheckoutStatus).not.toHaveBeenCalled();
    expect(listDirectory).not.toHaveBeenCalled();
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Verified non-Git folder.");
  });

  it("uses the native picker directly and ignores a cancelled selection", async () => {
    mocks.isLocal.mockReturnValue(true);
    vi.mocked(pickDirectory).mockResolvedValueOnce(null).mockResolvedValueOnce(plain);
    render();
    await chooseMini();
    await click("Browse folders");
    expect(onConnectFiles).not.toHaveBeenCalled();
    await click("Browse folders");
    expect(pickDirectory).toHaveBeenLastCalledWith(undefined, { createDirectory: true });
    expect(onConnectFiles).toHaveBeenCalledExactlyOnceWith({
      serverId: "mini",
      directory: plain,
      label: "Mac mini",
    });
    expect(getCheckoutStatus).not.toHaveBeenCalled();
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("checks the old path on the explicitly selected Mac mini and reuses an existing room only after confirmation", async () => {
    fetchWorkspaces.mockResolvedValue({
      entries: [{ id: "mini-room", workspaceDirectory: directory }],
      pageInfo: { hasMore: false },
    });
    const getClient = render();
    await chooseMini();
    await click("Start separate work");
    await click("Check the previous path on this host");
    expect(getCheckoutStatus).toHaveBeenCalledExactlyOnceWith(directory);
    expect(fetchWorkspaces).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    await click("Start separate work");
    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);
    expect(getClient.mock.calls.every(([id]) => id === "mini")).toBe(true);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("mini", { workspaceId: "mini-room" });
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it("does not provision when the selected host contains a different Git branch", async () => {
    getCheckoutStatus.mockResolvedValue({ ...checkout, currentBranch: "other" });
    render();
    await chooseMini();
    await click("Start separate work");
    await click("Check the previous path on this host");
    expect(host.textContent).toContain("could not be verified as the original Git checkout");
    expect(button("Start separate work")).toBeUndefined();
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it("allows selecting a separate non-Git folder without updating the original workspace", async () => {
    getCheckoutStatus.mockResolvedValue({ isGit: false });
    listDirectory.mockResolvedValue({ entries: [] });
    createWorkspace.mockResolvedValue({ error: null, workspace: { id: "new-mini-room" } });
    render();
    await chooseMini();
    await click("Start separate work");
    await click("Open a separate non-Git folder");
    await click(plain);
    await click("Check this folder");
    expect(host.textContent).not.toContain("Verified non-Git folder.");
    expect(createWorkspace).not.toHaveBeenCalled();
    await click("Start separate work");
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
