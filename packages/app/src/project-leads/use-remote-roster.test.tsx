// @vitest-environment jsdom
import React, { type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useRemoteRoster } from "./use-remote-roster";

const mocks = vi.hoisted(() => ({
  snapshot: undefined as unknown,
  listeners: new Set<() => void>(),
}));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getSnapshot: (serverId: string) => (serverId === "mini" ? mocks.snapshot : undefined),
    subscribeAll: (listener: () => void) => {
      mocks.listeners.add(listener);
      return () => mocks.listeners.delete(listener);
    },
  }),
  useHosts: () => [{ serverId: "mini", label: "Mac mini" }],
}));

const saved = (agentId: string, workspaceId = "workspace") => ({
  agentId,
  workspaceId,
  serverId: "mini",
  title: "Earning Studio · Mac mini",
});
const remote = (id: string, title = "Earning Studio", workspaceId = "workspace") => ({
  id,
  title,
  workspaceId,
  labels: { "paseo.role": "assistant" },
});

type Agent = ReturnType<typeof remote> & { archivedAt?: string };
type Fetch = (options: { agentId: string }) => Promise<{ agent: Agent } | null>;
const setup = (found: Agent[], fetch: Fetch) => {
  const client = {
    isConnected: true,
    getLastServerInfoMessage: () => ({ serverId: "mini" }),
    fetchAgent: vi.fn(fetch),
  };
  const initial = {
    client,
    agentDirectoryStatus: "ready",
    connectionEpoch: 1,
    clientGeneration: 1,
    connectionStatus: "online",
  };
  mocks.snapshot = initial;
  const sessionsFor = (agents: Agent[]) =>
    ({
      mini: { client, agents: new Map(agents.map((agent) => [agent.id, agent])) },
    }) as unknown as Parameters<typeof useRemoteRoster>[1];
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const result = renderHook(({ links, agents }) => useRemoteRoster(links, sessionsFor(agents)), {
    wrapper,
    initialProps: { links: [saved("old"), saved("current")], agents: found },
  });
  return {
    ...result,
    client,
    setRuntime(next: Partial<typeof initial>) {
      act(() => {
        mocks.snapshot = { ...(mocks.snapshot as typeof initial), ...next };
        for (const listener of mocks.listeners) listener();
      });
    },
  };
};

beforeEach(() => {
  mocks.snapshot = undefined;
  mocks.listeners.clear();
});
afterEach(cleanup);

it("checks exact missing ID without hiding the same-name current Lead, and updates live titles", async () => {
  const h = setup([remote("current")], async () => null);
  await waitFor(() =>
    expect(h.result.current.map((row) => row.state)).toEqual(["missing", "ready"]),
  );
  expect(h.client.fetchAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "old", timeout: 5000 });
  h.rerender({
    links: [saved("old"), saved("current")],
    agents: [remote("current", "Renamed")],
  });
  expect(h.result.current[1]?.title).toBe("Renamed · Mac mini");
});

it("revalidates on reconnect and never equates a cached miss with offline state", async () => {
  const h = setup([remote("current")], async () => null);
  await waitFor(() => expect(h.result.current[0]?.state).toBe("missing"));
  h.setRuntime({ connectionStatus: "offline" });
  expect(h.result.current.map((row) => row.state)).toEqual(["offline", "offline"]);
  h.client.fetchAgent.mockResolvedValueOnce({ agent: remote("old", "Restored") });
  h.setRuntime({
    connectionStatus: "online",
    connectionEpoch: 2,
    agentDirectoryStatus: "revalidating",
  });
  expect(h.result.current[0]?.state).toBe("checking");
  h.setRuntime({ agentDirectoryStatus: "ready" });
  await waitFor(() => expect(h.result.current[0]?.title).toBe("Restored · Mac mini"));
  expect(h.client.fetchAgent).toHaveBeenCalledTimes(2);
});

it("a failed exact request does not convert a link into a missing target", async () => {
  const h = setup([remote("current")], async () => {
    throw new Error("timeout");
  });
  await waitFor(() => expect(h.client.fetchAgent).toHaveBeenCalled());
  expect(h.result.current[0]?.state).toBe("checking");
});

it("rejects an archived target or a target no longer in the linked workspace", async () => {
  const h = setup([remote("current", "Moved", "different-workspace")], async () => ({
    agent: { ...remote("old"), archivedAt: "2026-12-02T00:00:00.000Z" },
  }));
  await waitFor(() =>
    expect(h.result.current.map((row) => row.state)).toEqual(["missing", "missing"]),
  );
});

it("rechecks an online deletion and favors a fresh live row over a late missing reply", async () => {
  let resolveLookup: (value: null) => void = () => {};
  const h = setup(
    [remote("old"), remote("current")],
    () =>
      new Promise((resolve) => {
        resolveLookup = resolve;
      }),
  );
  expect(h.result.current[0]?.state).toBe("ready");
  expect(h.client.fetchAgent).not.toHaveBeenCalled();
  h.rerender({ links: [saved("old"), saved("current")], agents: [remote("current")] });
  await waitFor(() => expect(h.client.fetchAgent).toHaveBeenCalled());
  expect(h.result.current[0]?.state).toBe("checking");
  h.rerender({
    links: [saved("old"), saved("current")],
    agents: [remote("old", "Recovered"), remote("current")],
  });
  await act(async () => resolveLookup(null));
  expect(h.result.current[0]?.state).toBe("ready");
  expect(h.result.current[0]?.title).toBe("Recovered · Mac mini");
});
