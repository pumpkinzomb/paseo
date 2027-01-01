import { describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import {
  serviceRows,
  selectWorkspaceServiceSummary,
  workspaceServiceLabelKey,
} from "./service-summary";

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
    ).toEqual({ name: "api", health: "unhealthy", total: 2, errors: 1 });
  });

  it("takes the first running service when none is failing", () => {
    expect(
      selectWorkspaceServiceSummary([
        script({ scriptName: "web", health: "healthy" }),
        script({ scriptName: "api", health: null }),
      ]),
    ).toEqual({ name: "web", health: "healthy", total: 2, errors: 0 });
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
    const key = workspaceServiceLabelKey({ name: "web", health: "unhealthy" });
    expect(i18n.t(key, { name: "web" })).toBe("Service web unhealthy");
  });

  it.each([["healthy"], [null]] as const)("treats %s as simply running", (health) => {
    const key = workspaceServiceLabelKey({ name: "web", health });
    expect(i18n.t(key, { name: "web" })).toBe("Service web running");
  });
});

it("keeps same-name services on both hosts and sorts errors first even outside the focused workspace", () => {
  const entries = ["book", "mini"].map(
    (workspaceKey, i) =>
      ({
        workspaceKey,
        scripts: [
          script({ health: i ? "unhealthy" : "healthy" }),
          script({ type: "script" }),
          script({ lifecycle: "stopped" }),
        ],
      }) as SidebarWorkspaceEntry,
  );
  expect(serviceRows(entries, null).map((r) => r.workspace.workspaceKey)).toEqual(["mini", "book"]);
  expect(serviceRows(entries, "book").map((r) => r.workspace.workspaceKey)).toEqual(["book"]);
  expect(serviceRows(entries, "deleted")).toEqual([]);
});
it("counts only running services and all failures", () => {
  expect(
    selectWorkspaceServiceSummary(
      [
        script({ health: "unhealthy" }),
        script({ health: "unhealthy" }),
        script({ health: "healthy" }),
        script({ type: "script" }),
        script({ lifecycle: "stopped" }),
      ],
      "book",
    ),
  ).toMatchObject({ workspaceKey: "book", total: 3, errors: 2 });
});
