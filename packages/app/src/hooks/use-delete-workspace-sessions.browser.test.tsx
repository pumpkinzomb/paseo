import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vitest/browser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useDeleteWorkspaceSessions } from "./use-delete-workspace-sessions";
const mocks = vi.hoisted(() => ({
  preview: vi.fn(),
  remove: vi.fn(),
  confirm: vi.fn(),
  closeTabs: vi.fn(),
  collectWorkspaces: vi.fn(() => new Map<string, string>()),
  close: vi.fn(),
  refresh: vi.fn(),
  supported: true,
  toast: { show: vi.fn(), error: vi.fn() },
}));
vi.mock("@/stores/navigation-active-workspace-store", () => ({
  useActiveWorkspaceSelection: () => null,
}));
vi.mock("@/utils/sidebar-workspace-archive-redirect", () => ({
  redirectIfArchivingActiveWorkspace: vi.fn(),
}));
vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => ({
    inspectWorkspaceSessionDeletion: mocks.preview,
    deleteWorkspaceSessions: mocks.remove,
  }),
  getHostRuntimeStore: () => ({ refreshDirectories: mocks.refresh }),
}));
vi.mock("@/runtime/host-features", () => ({
  useHostFeature: (_server: string, feature: string) =>
    feature === "workspaceRecordCascadeDeletion" ? mocks.supported : true,
}));
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: mocks.confirm }));
vi.mock("@/contexts/toast-context", () => ({ useToast: () => mocks.toast }));
vi.mock("@/default-assistant/conversation", () => ({
  ASSISTANT_CONVERSATION_QUERY_ROOT: "testConversation",
}));
vi.mock("@/default-assistant/lifecycle-layout", () => ({
  closeSessionTabs: mocks.closeTabs,
  collectSessionWorkspaces: mocks.collectWorkspaces,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, args?: { count: number; running?: number }) => {
      if (!args) return key;
      return args.running === undefined
        ? `${key}:${args.count}`
        : `${key}:${args.running}/${args.count}`;
    },
  }),
}));
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.clearAllMocks();
  mocks.supported = true;
  mocks.collectWorkspaces.mockReturnValue(new Map());
  mocks.preview.mockResolvedValue(samplePreview());
  mocks.remove.mockResolvedValue({
    agentIds: ["parent", "segment", "child"],
    workspaceIds: ["workspace"],
    error: null,
  });
  mocks.confirm.mockResolvedValue(false);
  mocks.refresh.mockResolvedValue(undefined);
});
afterEach(cleanup);
function samplePreview(
  affected = ["parent", "segment", "child"],
  workspaceIds = ["workspace"],
  running = ["child"],
  baseIds = affected,
) {
  return {
    agentIds: baseIds,
    workspaceIds,
    deletePlan: {
      token: "prepared-token",
      agentIds: affected,
      descendantCount: affected.length,
      activeDescendantCount: running.length,
      runningAgentIds: running,
    },
    error: null,
  };
}
function Harness({
  workspaceId = "workspace",
  history = false,
}: {
  workspaceId?: string;
  history?: boolean;
}) {
  const { remove, pending } = useDeleteWorkspaceSessions(
    "host",
    workspaceId,
    mocks.close,
    history
      ? {
          historyScope: {
            roomWorkspaceId: "room",
            leadAssociation: {
              serverId: "host",
              roomWorkspaceId: "room",
              logicalId: "logical-A",
              anchorAgentId: "anchor-A",
            },
          },
        }
      : undefined,
  );
  return (
    <button type="button" disabled={!remove || pending} onClick={remove}>
      Delete
    </button>
  );
}
function show() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness />
    </QueryClientProvider>,
  );
}
it("Cancel leaves the entire group intact", async () => {
  show();
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
  expect(mocks.remove).not.toHaveBeenCalled();
});
it("an idle group containing only the lead still requires explicit confirmation", async () => {
  let approve!: (confirmed: boolean) => void;
  mocks.preview.mockResolvedValue(samplePreview(["lead"], ["workspace"], []));
  mocks.remove.mockResolvedValue({ agentIds: ["lead"], workspaceIds: ["workspace"], error: null });
  mocks.confirm.mockImplementation(
    () =>
      new Promise<boolean>((done) => {
        approve = done;
      }),
  );
  show();
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
  expect(mocks.confirm).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "workspaceSessionDeletion.title",
      message: "workspaceSessionDeletion.idleConfirm:1",
      confirmLabel: "assistantLifecycle.delete",
      destructive: true,
    }),
  );
  expect(mocks.remove).not.toHaveBeenCalled();
  approve(true);
  await waitFor(() =>
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(
      "workspace",
      ["lead"],
      ["workspace"],
      false,
      undefined,
      { deletePlanToken: "prepared-token" },
    ),
  );
});

it("Cancel leaves an idle lead's session and timeline intact", async () => {
  mocks.preview.mockResolvedValue(samplePreview(["lead"], ["workspace"], []));
  show();
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(false),
  );
  expect(mocks.remove).not.toHaveBeenCalled();
  expect(mocks.closeTabs).not.toHaveBeenCalled();
});

it("an empty workspace asks to remove its workspace record rather than delete sessions", async () => {
  mocks.preview.mockResolvedValue(samplePreview([], ["workspace"], []));
  show();
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() =>
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "workspaceSessionDeletion.historyTitle",
        message: "workspaceSessionDeletion.emptyConfirm",
        confirmLabel: "workspaceSessionDeletion.historyMenu",
      }),
    ),
  );
  expect(mocks.remove).not.toHaveBeenCalled();
});

it("one confirmation deletes the full authoritative group with no session picker", async () => {
  mocks.confirm.mockResolvedValue(true);
  show();
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() =>
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(
      "workspace",
      ["parent", "segment", "child"],
      ["workspace"],
      false,
      undefined,
      { deletePlanToken: "prepared-token" },
    ),
  );
  expect(mocks.confirm.mock.calls[0][0]).toMatchObject({
    message: "workspaceSessionDeletion.cascadeConfirm:1/3",
    confirmLabel: "sessionRecordDeletion.cascadeAction",
  });
  expect(mocks.close).toHaveBeenCalledTimes(1);
});
it("repeated clicks cannot send duplicate deletion requests", async () => {
  mocks.confirm.mockResolvedValue(true);
  show();
  const button = screen.getByRole("button");
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(mocks.close).toHaveBeenCalledTimes(1));
  expect(mocks.remove).toHaveBeenCalledTimes(1);
});
it("running work blocks the entire group before confirmation", async () => {
  mocks.preview.mockResolvedValue({
    agentIds: [],
    error: "Conversation has running work or pending approval.",
  });
  show();
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() =>
    expect(mocks.toast.error).toHaveBeenCalledWith("workspaceSessionDeletion.busy"),
  );
  expect(mocks.confirm).not.toHaveBeenCalled();
  expect(mocks.remove).not.toHaveBeenCalled();
});
it("unmount while previewing prevents an obsolete confirmation or deletion", async () => {
  let resolve!: (value: unknown) => void;
  mocks.preview.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const view = show();
  fireEvent.click(screen.getByRole("button"));
  view.unmount();
  resolve({ agentIds: ["a"], error: null });
  await Promise.resolve();
  expect(mocks.confirm).not.toHaveBeenCalled();
  expect(mocks.remove).not.toHaveBeenCalled();
});
it("a changed group is never retried automatically", async () => {
  mocks.confirm.mockResolvedValue(true);
  mocks.remove.mockResolvedValue({ agentIds: [], error: "Group changed" });
  show();
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("Group changed"));
  expect(mocks.remove).toHaveBeenCalledTimes(1);
  expect(mocks.close).not.toHaveBeenCalled();
});
it("unsupported hosts cannot silently fall back to per-session deletion", () => {
  mocks.supported = false;
  show();
  fireEvent.click(screen.getByRole("button"));
  expect(mocks.preview).not.toHaveBeenCalled();
});

it("refreshes and reports partial completion without retrying", async () => {
  mocks.confirm.mockResolvedValue(true);
  mocks.remove.mockResolvedValue({
    agentIds: ["parent"],
    error: "Deletion was partially completed. Disk failed",
  });
  show();
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() =>
    expect(mocks.toast.error).toHaveBeenCalledWith("workspaceSessionDeletion.partial"),
  );
  expect(mocks.refresh).toHaveBeenCalled();
  expect(mocks.closeTabs).toHaveBeenCalledWith(
    "host",
    ["parent"],
    new Map([["parent", "workspace"]]),
  );
  expect(mocks.remove).toHaveBeenCalledTimes(1);
});
it("a lost deletion response is uncertain, not safe to repeat", async () => {
  mocks.confirm.mockResolvedValue(true);
  mocks.remove.mockRejectedValue(new Error("Disconnected"));
  show();
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() =>
    expect(mocks.toast.error).toHaveBeenCalledWith("workspaceSessionDeletion.uncertain"),
  );
  expect(mocks.refresh).toHaveBeenCalled();
  expect(mocks.remove).toHaveBeenCalledTimes(1);
});
it("changing the target while confirming cancels the old scope", async () => {
  let resolve!: (value: boolean) => void;
  mocks.confirm.mockImplementation(
    () =>
      new Promise<boolean>((done) => {
        resolve = done;
      }),
  );
  const client = new QueryClient();
  const tree = (workspaceId: string) => (
    <QueryClientProvider client={client}>
      <Harness workspaceId={workspaceId} />
    </QueryClientProvider>
  );
  const view = render(tree("workspace"));
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
  view.rerender(tree("other"));
  resolve(true);
  await Promise.resolve();
  expect(mocks.remove).not.toHaveBeenCalled();
});

it("sends the confirmed descendant workspace scope and closes child tabs in their own workspace", async () => {
  mocks.confirm.mockResolvedValue(true);
  mocks.preview.mockResolvedValue(
    samplePreview(["parent", "child"], ["workspace", "child-workspace"], ["child"], ["parent"]),
  );
  mocks.remove.mockResolvedValue({
    agentIds: ["parent", "child"],
    workspaceIds: ["workspace", "child-workspace"],
    error: null,
  });
  mocks.collectWorkspaces.mockReturnValue(
    new Map([
      ["parent", "workspace"],
      ["child", "child-workspace"],
    ]),
  );
  show();
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() =>
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(
      "workspace",
      ["parent"],
      ["workspace", "child-workspace"],
      false,
      undefined,
      { deletePlanToken: "prepared-token" },
    ),
  );
  expect(mocks.closeTabs).toHaveBeenCalledWith(
    "host",
    ["parent", "child"],
    new Map([
      ["parent", "workspace"],
      ["child", "child-workspace"],
    ]),
  );
});

it("empty history removal freezes one archived record revision without deleting native sessions", async () => {
  mocks.preview.mockResolvedValue({
    ...samplePreview([], ["empty"], []),
    workspaceRevision: "revision",
  });
  mocks.remove.mockResolvedValue({ agentIds: [], workspaceIds: ["empty"], error: null });
  mocks.confirm.mockResolvedValue(true);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness workspaceId="empty" history />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(mocks.remove).toHaveBeenCalledOnce());
  const scope = {
    roomWorkspaceId: "room",
    leadAssociation: {
      serverId: "host",
      roomWorkspaceId: "room",
      logicalId: "logical-A",
      anchorAgentId: "anchor-A",
    },
  };
  expect(mocks.preview).toHaveBeenCalledWith("empty", scope, { cascadeRecordsOnly: true });
  expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: "workspaceSessionDeletion.emptyConfirm" }),
  );
  expect(mocks.remove).toHaveBeenCalledWith(
    "empty",
    [],
    ["empty"],
    false,
    { scope, revision: "revision" },
    { deletePlanToken: "prepared-token" },
  );
});
it("history removal refuses unscoped/descendant previews and old host support", async () => {
  mocks.preview.mockResolvedValue({
    ...samplePreview([], ["empty", "sibling"], []),
    workspaceRevision: "revision",
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness workspaceId="empty" history />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
  expect(mocks.confirm).not.toHaveBeenCalled();
  expect(mocks.remove).not.toHaveBeenCalled();
});

it("confirmed idle group includes joined records but no native deletion", async () => {
  mocks.preview.mockResolvedValue(
    samplePreview(["parent", "archived-child"], ["workspace"], [], ["parent"]),
  );
  mocks.confirm.mockResolvedValue(true);
  let finish!: (result: unknown) => void;
  mocks.remove.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  show();
  await page.getByRole("button", { name: "Delete" }).click();
  await waitFor(() => expect(mocks.remove).toHaveBeenCalledOnce());
  expect(mocks.preview).toHaveBeenCalledExactlyOnceWith("workspace", undefined, {
    cascadeRecordsOnly: true,
  });
  expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(
    "workspace",
    ["parent"],
    ["workspace"],
    false,
    undefined,
    { deletePlanToken: "prepared-token" },
  );
  expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: "workspaceSessionDeletion.idleConfirm:2" }),
  );
  expect(mocks.toast.show).not.toHaveBeenCalled();
  finish({ agentIds: ["archived-child", "parent"], workspaceIds: ["workspace"], error: null });
  await waitFor(() => expect(mocks.close).toHaveBeenCalledOnce());
  expect(mocks.toast.show).toHaveBeenCalledOnce();
});

it.each([
  { agents: ["parent"], groups: ["workspace"] },
  { agents: ["parent", "segment", "child"], groups: ["wrong"] },
  { agents: ["parent", "segment", "foreign"], groups: ["workspace"] },
  { agents: ["parent", "segment", "child"], groups: undefined },
])(
  "does not claim success or close any tabs for a malformed success receipt",
  async ({ agents, groups }) => {
    mocks.confirm.mockResolvedValue(true);
    mocks.remove.mockResolvedValue({ agentIds: agents, workspaceIds: groups, error: null });
    show();
    await page.getByRole("button", { name: "Delete" }).click();
    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith("workspaceSessionDeletion.uncertain"),
    );
    expect(mocks.toast.show).not.toHaveBeenCalled();
    expect(mocks.closeTabs).not.toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(mocks.remove).toHaveBeenCalledOnce();
  },
);

it("requires a genuine new scope even if an old preview says it can delete", async () => {
  mocks.preview.mockResolvedValue({
    agentIds: ["parent"],
    workspaceIds: ["workspace"],
    error: null,
  });
  show();
  await page.getByRole("button", { name: "Delete" }).click();
  await waitFor(() =>
    expect(mocks.toast.error).toHaveBeenCalledWith("workspaceSessionDeletion.moved"),
  );
  expect(mocks.confirm).not.toHaveBeenCalled();
  expect(mocks.remove).not.toHaveBeenCalled();
});
