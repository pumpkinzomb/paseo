import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SchedulesTable, type ScheduleRowView } from "./schedules-table";

const mutations = vi.hoisted(() => ({
  pause: vi.fn(),
  resume: vi.fn(),
  run: vi.fn(),
}));
vi.mock("@/hooks/use-schedule-mutations", () => ({
  useScheduleMutations: ({ serverId }: { serverId: string }) => ({
    pauseSchedule: (id: string) => mutations.pause(serverId, id),
    resumeSchedule: (id: string) => mutations.resume(serverId, id),
    runScheduleNow: (id: string) => mutations.run(serverId, id),
  }),
}));
vi.mock("lucide-react-native", () => {
  const Icon = () => null;
  return {
    MoreVertical: Icon,
    Pause: Icon,
    Pencil: Icon,
    Play: Icon,
    RotateCw: Icon,
    Trash2: Icon,
  };
});
vi.mock("@/components/provider-icons", () => ({
  useProviderIcon: () => () => null,
}));
vi.mock("@/constants/layout", () => ({ useIsCompactFormFactor: () => false }));
vi.mock("@/hooks/use-time-ago", () => ({ useTimeAgo: () => "now" }));
vi.mock("@/utils/confirm-dialog", () => ({
  confirmDialog: () => Promise.resolve(false),
}));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: () => null,
  DropdownMenuSeparator: () => null,
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled,
    testID,
  }: {
    children: ReactNode;
    onSelect(): void;
    disabled?: boolean;
    testID: string;
  }) => (
    <button data-testid={testID} disabled={disabled} onClick={onSelect}>
      {children}
    </button>
  ),
}));

const heartbeat = {
  id: "heartbeat-1",
  name: "PM Heartbeat",
  prompt: "Fixture",
  serverId: "original-host",
  serverName: "Original Mac",
  target: { type: "agent", agentId: "00000000-0000-4000-8000-000000000002" },
  cadence: { type: "every", everyMs: 60_000 },
  status: "active",
  nextRunAt: "2026-07-02T01:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
  createdAt: "2026-07-01T00:00:00.000Z",
  lastRunAt: null,
  pausedAt: null,
  expiresAt: null,
  maxRuns: null,
} as const;

it("pauses and resumes a Heartbeat on its originating host without adding Run now", async () => {
  vi.stubGlobal("React", React);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const base: ScheduleRowView = {
    schedule: heartbeat,
    state: "active",
    provider: null,
    targetLabel: "Agent not listed on this host",
    serverName: "Original Mac",
    singleHost: false,
  };
  const get = (name: string) =>
    container.querySelector<HTMLButtonElement>(
      `[data-testid="schedule-menu-${name}-${heartbeat.id}"]`,
    );
  try {
    act(() => root.render(<SchedulesTable rows={[base]} onEditSchedule={vi.fn()} />));
    expect(container.textContent).toContain("Original Mac");
    expect(get("run")).toBeNull();
    expect(get("pause")?.textContent).toBe("Pause heartbeat");
    expect(get("pause")?.disabled).toBe(false);
    await act(async () => get("pause")!.click());
    expect(mutations.pause).toHaveBeenCalledExactlyOnceWith("original-host", heartbeat.id);
    act(() =>
      root.render(
        <SchedulesTable
          rows={[
            {
              ...base,
              state: "paused",
              schedule: { ...heartbeat, status: "paused", nextRunAt: null },
            },
          ]}
          onEditSchedule={vi.fn()}
        />,
      ),
    );
    expect(get("resume")?.disabled).toBe(false);
    await act(async () => get("resume")!.click());
    expect(mutations.resume).toHaveBeenCalledExactlyOnceWith("original-host", heartbeat.id);
    expect(mutations.run).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
