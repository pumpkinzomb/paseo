import React, { useCallback } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDeleteSessionRecord } from "./use-delete-session-record";
const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  deleteRecord: vi.fn(),
  deleteConversation: vi.fn(),
  prepare: vi.fn(),
  cascade: vi.fn(),
  cascadeSupported: false,
  confirm: vi.fn(),
  refresh: vi.fn(),
  toast: { show: vi.fn(), error: vi.fn() },
  supported: true,
  manager: false,
}));
vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => ({
    fetchAgent: mocks.fetch,
    deleteAgentRecord: mocks.deleteRecord,
    mutateAssistantConversation: mocks.deleteConversation,
    prepareAgentRecordDeletion: mocks.prepare,
    cascadeDeleteAgentRecord: mocks.cascade,
  }),
  getHostRuntimeStore: () => ({ refreshDirectories: mocks.refresh }),
}));
vi.mock("@/runtime/host-features", () => ({
  useHostFeature: (_serverId: string, feature: string) =>
    feature === "agentRecordCascadeDeletion" ? mocks.cascadeSupported : mocks.supported,
}));
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: mocks.confirm }));
vi.mock("@/contexts/toast-context", () => ({ useToast: () => mocks.toast }));
vi.mock("@/default-assistant/conversation", () => ({
  ASSISTANT_CONVERSATION_QUERY_ROOT: "testConversation",
}));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: Object.assign(() => mocks.manager, {
    getState: () => ({ sessions: {} }),
  }),
}));
vi.mock("@/stores/workspace-layout-store", () => ({
  useWorkspaceLayoutStore: { getState: () => ({}) },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: { activeCount?: number; descendantCount?: number }) =>
      values ? `${key}:${values.activeCount}/${values.descendantCount}` : key,
  }),
}));
beforeEach(() => {
  vi.stubGlobal("React", React);
  mocks.supported = true;
  mocks.cascadeSupported = false;
  mocks.manager = false;
  mocks.fetch.mockReset().mockImplementation(async () => ({
    agent: {
      id: "test",
      labels: mocks.manager ? { "paseo.role": "assistant" } : {},
    },
  }));
  mocks.deleteRecord.mockReset().mockResolvedValue({ agentIds: ["test"], error: null });
  mocks.deleteConversation.mockReset().mockResolvedValue({ agentIds: ["test"], error: null });
  mocks.prepare.mockReset().mockResolvedValue(preview());
  mocks.cascade
    .mockReset()
    .mockResolvedValue({ agentIds: ["test", "idle", "archived"], error: null });
  mocks.confirm.mockReset().mockResolvedValue(false);
  mocks.refresh.mockReset().mockResolvedValue(undefined);
  mocks.toast.show.mockReset();
  mocks.toast.error.mockReset();
});
afterEach(cleanup);
function Harness({ workspaceId }: { workspaceId?: string }) {
  const remove = useDeleteSessionRecord("fake", "test", undefined, workspaceId);
  const handleClick = useCallback(() => {
    void remove?.();
  }, [remove]);
  return (
    <button type="button" disabled={!remove} onClick={handleClick}>
      Delete
    </button>
  );
}
function show(workspaceId?: string) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness workspaceId={workspaceId} />
    </QueryClientProvider>,
  );
}
describe("session delete routing (no real backend)", () => {
  it("refuses a stale workspace target before confirmation", async () => {
    mocks.fetch.mockResolvedValue({
      agent: { id: "test", title: "Moved", workspaceId: "other", labels: {} },
    });
    show("expected");
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith("workspaceSessionDeletion.moved"),
    );
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.deleteRecord).not.toHaveBeenCalled();
  });
  it("names the selected session in the final confirmation", async () => {
    mocks.fetch.mockResolvedValue({
      agent: { id: "test", title: "Chosen task", labels: {} },
    });
    show();
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.confirm.mock.calls[0][0].title).toBe("sessionRecordDeletion.title: Chosen task");
  });
  it("cancel preserves an ordinary session", async () => {
    show();
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.confirm.mock.calls[0][0].message).toBe("sessionRecordDeletion.confirm");
    expect(mocks.deleteRecord).not.toHaveBeenCalled();
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
  });
  it("confirmed ordinary deletion calls only the single-record API", async () => {
    mocks.confirm.mockResolvedValue(true);
    show();
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(mocks.deleteRecord).toHaveBeenCalledExactlyOnceWith("test"));
    expect(mocks.deleteConversation).not.toHaveBeenCalled();
  });
  it("manager tabs use whole-conversation confirmation and API", async () => {
    mocks.manager = true;
    mocks.confirm.mockResolvedValue(true);
    show();
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() =>
      expect(mocks.deleteConversation).toHaveBeenCalledExactlyOnceWith("test", "delete"),
    );
    expect(mocks.confirm.mock.calls[0][0].message).toBe("assistantLifecycle.deleteConfirm");
    expect(mocks.deleteRecord).not.toHaveBeenCalled();
  });
  it("server rejection is shown and never retried", async () => {
    mocks.confirm.mockResolvedValue(true);
    mocks.deleteRecord.mockRejectedValue(new Error("Working child"));
    show();
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("Working child"));
    expect(mocks.deleteRecord).toHaveBeenCalledTimes(1);
  });
  it("does not offer deletion on an older server", () => {
    mocks.supported = false;
    show();
    fireEvent.click(screen.getByRole("button"));
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

function preview(active: string[] = [], token = "exact-plan") {
  return {
    plan: {
      token,
      agentIds: ["test", "idle", "archived"],
      descendantCount: 2,
      activeDescendantCount: active.length,
      runningAgentIds: active,
    },
    error: null,
  };
}

describe("attached session deletion (prepared scope, synthetic only)", () => {
  beforeEach(() => {
    mocks.cascadeSupported = true;
  });

  it.each([false, true])(
    "requires confirmation when no child is running (manager=%s)",
    async (manager) => {
      mocks.manager = manager;
      let approve!: (value: boolean) => void;
      mocks.confirm.mockReturnValue(new Promise((resolve) => (approve = resolve)));
      let finish!: (value: { agentIds: string[]; error: null }) => void;
      mocks.cascade.mockReturnValue(new Promise((resolve) => (finish = resolve)));
      show();
      await pageDelete();
      await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
      expect(mocks.confirm.mock.calls[0][0]).toMatchObject({
        title: "sessionRecordDeletion.cascadeIdleTitle",
        message: "sessionRecordDeletion.cascadeIdleConfirm:0/2",
        confirmLabel: "assistantLifecycle.delete",
        destructive: true,
      });
      expect(mocks.cascade).not.toHaveBeenCalled();
      approve(true);
      await waitFor(() =>
        expect(mocks.cascade).toHaveBeenCalledExactlyOnceWith("test", "exact-plan"),
      );
      expect(mocks.deleteConversation).not.toHaveBeenCalled();
      expect(mocks.deleteRecord).not.toHaveBeenCalled();
      expect(mocks.toast.show).not.toHaveBeenCalled();
      finish({ agentIds: ["archived", "test", "idle"], error: null });
      await waitFor(() =>
        expect(mocks.toast.show).toHaveBeenCalledWith("sessionRecordDeletion.done", {
          variant: "success",
        }),
      );
    },
  );

  it("warns how many stop and how many are deleted, then binds exact reviewed token", async () => {
    mocks.fetch.mockResolvedValue({ agent: { id: "test", title: "Parent", workspaceId: "bound" } });
    mocks.prepare.mockResolvedValue(preview(["idle"], "reviewed"));
    let approve!: (value: boolean) => void;
    mocks.confirm.mockReturnValue(new Promise((resolve) => (approve = resolve)));
    show("bound");
    await pageDelete();
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith("test", "bound");
    expect(mocks.confirm.mock.calls[0][0]).toMatchObject({
      title: "sessionRecordDeletion.cascadeTitle Parent",
      message: "sessionRecordDeletion.cascadeConfirm:1/2",
      confirmLabel: "sessionRecordDeletion.cascadeAction",
      destructive: true,
    });
    expect(mocks.cascade).not.toHaveBeenCalled();
    approve(true);
    await waitFor(() => expect(mocks.cascade).toHaveBeenCalledExactlyOnceWith("test", "reviewed"));
  });

  it.each([[[]], [["idle"]]])(
    "does not mutate after cancellation or unmount (running=%j)",
    async (active) => {
      mocks.prepare.mockResolvedValue(preview(active));
      let approve!: (value: boolean) => void;
      mocks.confirm.mockReturnValue(new Promise((resolve) => (approve = resolve)));
      const view = show();
      await pageDelete();
      await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
      approve(false);
      await waitFor(() => expect(mocks.cascade).not.toHaveBeenCalled());
      view.unmount();
      const next = show();
      mocks.confirm.mockReturnValue(new Promise((resolve) => (approve = resolve)));
      await pageDelete();
      await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(2));
      next.unmount();
      approve(true);
      await Promise.resolve();
      expect(mocks.cascade).not.toHaveBeenCalled();
    },
  );

  it("shows changed scope and only uses a freshly reviewed plan on a new click", async () => {
    mocks.confirm.mockResolvedValue(true);
    mocks.prepare
      .mockResolvedValueOnce(preview(["idle"], "stale"))
      .mockResolvedValue(preview(["archived"], "fresh"));
    mocks.cascade.mockResolvedValueOnce({ agentIds: [], error: "Scope changed; review again." });
    show();
    await pageDelete();
    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith("Scope changed; review again."),
    );
    expect(mocks.cascade).toHaveBeenCalledExactlyOnceWith("test", "stale");
    expect(mocks.toast.show).not.toHaveBeenCalled();
    await pageDelete();
    await waitFor(() => expect(mocks.cascade).toHaveBeenLastCalledWith("test", "fresh"));
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ids: ["test", "idle"] },
    { ids: ["test", "idle", "unrelated"] },
    { ids: ["test", "idle", "idle"] },
  ])("never claims success for an incomplete or different deleted set ($ids)", async ({ ids }) => {
    mocks.confirm.mockResolvedValue(true);
    mocks.cascade.mockResolvedValue({ agentIds: ids, error: null });
    show();
    await pageDelete();
    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith("sessionRecordDeletion.cascadeUnverified"),
    );
    expect(mocks.toast.show).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("rejects an invalid prepared scope before any confirmation or mutation", async () => {
    const response = preview(["not-in-scope"]);
    mocks.prepare.mockResolvedValue(response);
    show();
    await pageDelete();
    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith("sessionRecordDeletion.cascadeUnavailable"),
    );
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.cascade).not.toHaveBeenCalled();
  });
});

async function pageDelete() {
  // Browser-provider click dispatch, not a manually fired React event.
  await page.getByRole("button", { name: "Delete" }).click();
}
