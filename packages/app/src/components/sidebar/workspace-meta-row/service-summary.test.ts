import {
  collectRunningExecutions,
  collectUnassignedExecutions,
  type ExecutionWorkspace,
} from "../running-executions";
import type { HostTerminalSnapshot } from "@/plugins/client-state/terminals";
import { describe, expect, it } from "vitest";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { selectWorkspaceServiceSummary, workspaceServiceLabelKey } from "./service-summary";

type Script = SidebarWorkspaceEntry["scripts"][number];

function script(overrides: Partial<Script>): Script {
  return {
    scriptName: "dev",
    type: "service",
    hostname: "localhost",
    port: null,
    proxyUrl: null,
    lifecycle: "running",
    health: null,
    exitCode: null,
    terminalId: null,
    ...overrides,
  } as Script;
}

describe("selectWorkspaceServiceSummary", () => {
  it("returns nothing when no service is running", () => {
    expect(selectWorkspaceServiceSummary([])).toBeNull();
    expect(selectWorkspaceServiceSummary([script({ lifecycle: "stopped" })])).toBeNull();
  });

  it("reports a running service by name", () => {
    expect(selectWorkspaceServiceSummary([script({ scriptName: "web" })])).toEqual({
      name: "web",
      health: null,
    });
  });

  it("ignores plain commands entirely", () => {
    // A test watcher running says nothing about whether the workspace is up.
    expect(
      selectWorkspaceServiceSummary([script({ scriptName: "test", type: "script" })]),
    ).toBeNull();
  });

  it("prefers an unhealthy service over a healthy one regardless of order", () => {
    expect(
      selectWorkspaceServiceSummary([
        script({ scriptName: "web", health: "healthy" }),
        script({ scriptName: "api", health: "unhealthy" }),
      ]),
    ).toEqual({ name: "api", health: "unhealthy" });
  });

  it("takes the first running service when none is failing", () => {
    expect(
      selectWorkspaceServiceSummary([
        script({ scriptName: "web", health: "healthy" }),
        script({ scriptName: "api", health: null }),
      ]),
    ).toEqual({ name: "web", health: "healthy" });
  });

  it("skips a stopped service to reach a running one", () => {
    expect(
      selectWorkspaceServiceSummary([
        script({ scriptName: "web", lifecycle: "stopped" }),
        script({ scriptName: "api" }),
      ]),
    ).toEqual({ name: "api", health: null });
  });
});

describe("workspaceServiceLabelKey", () => {
  it("names an unhealthy service differently from a running one", () => {
    expect(workspaceServiceLabelKey({ name: "web", health: "unhealthy" })).toBe(
      "workspace.status.serviceUnhealthy",
    );
  });

  it.each([["healthy"], [null]] as const)("treats %s as simply running", (health) => {
    expect(workspaceServiceLabelKey({ name: "web", health })).toBe(
      "workspace.status.serviceRunning",
    );
  });
});

function executionWorkspace(
  overrides: Partial<ExecutionWorkspace["workspace"]> = {},
): ExecutionWorkspace {
  return {
    hostId: "host",
    workspace: {
      id: "child",
      projectId: "project",
      name: "Child",
      title: null,
      workspaceDirectory: "/repo/.dev/task",
      scripts: [],
      ...overrides,
    },
  };
}
function executionTerminal(
  overrides: Partial<HostTerminalSnapshot["terminal"]> = {},
): HostTerminalSnapshot {
  return {
    hostId: "host",
    terminal: { id: "preview", name: "Sunny avatar preview", cwd: "/repo/.dev/task", ...overrides },
  };
}
describe("project running executions", () => {
  it("keeps a child terminal without requiring an active agent or workspace selection", () => {
    const items = collectRunningExecutions([executionWorkspace()], [executionTerminal()]);
    expect(items).toMatchObject([
      { title: "Sunny avatar preview", workspaceId: "child", kind: "terminal", url: null },
    ]);
  });
  it("uses workspace identity instead of guessing by directory", () => {
    expect(
      collectRunningExecutions(
        [executionWorkspace()],
        [executionTerminal({ workspaceId: "other" })],
      ),
    ).toEqual([]);
    expect(
      collectRunningExecutions(
        [executionWorkspace()],
        [executionTerminal({ workspaceId: "child", cwd: "/elsewhere" })],
      ),
    ).toHaveLength(1);
  });
  it("never assigns ambiguous legacy terminals or descendant paths", () => {
    const first = executionWorkspace();
    const second = executionWorkspace({ id: "second" });
    expect(collectRunningExecutions([first, second], [executionTerminal()])).toEqual([]);
    expect(
      collectRunningExecutions([first], [executionTerminal({ cwd: "/repo/.dev/task/nested" })]),
    ).toEqual([]);
  });
  it("does not leak terminal ownership between hosts", () => {
    const terminal = { ...executionTerminal(), hostId: "remote" };
    expect(collectRunningExecutions([executionWorkspace()], [terminal])).toEqual([]);
  });
  it("shows one running service with its address, not a duplicate terminal", () => {
    const workspace = executionWorkspace({
      scripts: [script({ terminalId: "preview", proxyUrl: "https://web.example.test" })],
    });
    const items = collectRunningExecutions([workspace], [executionTerminal()]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "service",
      scriptName: "dev",
      terminalId: "preview",
      url: "https://web.example.test",
    });
  });
  it("keeps an unsupervised terminal visible even when its configured service says stopped", () => {
    const workspace = executionWorkspace({
      scripts: [script({ terminalId: "preview", lifecycle: "stopped" })],
    });
    expect(collectRunningExecutions([workspace], [executionTerminal()])).toMatchObject([
      { kind: "terminal" },
    ]);
  });
  it("removes stopped services and closed terminals from the next observation", () => {
    const workspace = executionWorkspace({ scripts: [script({ lifecycle: "stopped" })] });
    expect(collectRunningExecutions([workspace], [])).toEqual([]);
  });
});

it("keeps terminals whose workspace has disappeared reachable in the unassigned inventory", () => {
  const terminal = executionTerminal({ workspaceId: "archived" });
  expect(collectUnassignedExecutions([executionWorkspace()], [terminal])).toMatchObject([
    { title: "Sunny avatar preview", workspaceId: null, terminalId: "preview" },
  ]);
  expect(collectUnassignedExecutions([executionWorkspace()], [executionTerminal()])).toEqual([]);
});
