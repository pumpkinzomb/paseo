import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useMemoryActivity } from "./memory-activity";
const data = vi.hoisted(() => ({
  client: { manageOwnerMemory: vi.fn() },
  connected: true,
  tail: new Map<string, unknown[]>(),
}));
vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => data.client,
  useHostRuntimeIsConnected: () => data.connected,
}));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: (read: (state: unknown) => unknown) =>
    read({ sessions: { book: { agentStreamTail: data.tail } } }),
}));
it("keeps the composer busy across overlapping jobs and clears after completion or disconnect", async () => {
  const read = data.client.manageOwnerMemory;
  const status = (running: boolean) => ({ context: { repair: { running } } });
  read.mockResolvedValue(status(true));
  const { result, rerender, unmount } = renderHook(
    ({ open }) => useMemoryActivity("book", "lead", open),
    { initialProps: { open: false } },
  );
  await waitFor(() => expect(result.current).toBe("leadIdentity.history.working"));
  expect(read).toHaveBeenCalledWith({ kind: "read", progressOnly: true }, "lead");
  data.tail.set("lead", [{ kind: "compaction", status: "loading" }]);
  rerender({ open: false });
  expect(result.current).toBe("message.compaction.loading");
  data.tail.set("lead", [{ kind: "compaction", status: "completed", outcome: "failed" }]);
  rerender({ open: true });
  expect(result.current).toBe("leadIdentity.history.working");
  read.mockResolvedValue(status(false));
  rerender({ open: false });
  await waitFor(() => expect(result.current).toBeNull());
  data.tail.set("lead", [{ kind: "compaction", status: "loading" }, { kind: "turn_summary" }]);
  rerender({ open: false });
  expect(result.current).toBeNull();
  data.connected = false;
  act(() => rerender({ open: true }));
  expect(result.current).toBeNull();
  unmount();
});
