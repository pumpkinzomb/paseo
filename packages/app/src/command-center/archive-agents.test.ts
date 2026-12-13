import { describe, expect, it, vi } from "vitest";
import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";
import { buildArchivedAgentRows } from "./archive-agents";

function record(serverId: string, options: Partial<AggregatedAgent> = {}): AggregatedAgent {
  return {
    id: "same-agent",
    workspaceId: "same-workspace",
    serverId,
    serverLabel: serverId,
    provider: "codex",
    title: "Merge review",
    archivedAt: new Date("2026-12-13T01:00:00Z"),
    ...options,
  } as AggregatedAgent;
}

describe("Neko command center archive", () => {
  it("keeps identical names and IDs separate by host and opens the exact selected Lead", () => {
    const open = vi.fn();
    const rows = buildArchivedAgentRows({
      agents: [record("MacBook"), record("Mini"), record("Mini"), record("Offline", { archivedAt: null })],
      query: "",
      matchedByHost: false,
      fallbackTitle: "Agent",
      open,
    });
    expect(rows.map(({ id }) => id)).toEqual([
      "archived-agent:MacBook:same-agent", "archived-agent:Mini:same-agent",
    ]);
    expect(rows[1].subtitle).toContain("Mini");
    rows[1].run();
    expect(open).toHaveBeenCalledWith({
      serverId: "Mini", workspaceId: "same-workspace", agentId: "same-agent",
    });
  });

  it("filters locally when host search is unsupported without presenting active agents", () => {
    const rows = buildArchivedAgentRows({
      agents: [record("Mini"), record("MacBook", { title: "Build review" }), record("Mini", { id: "active", archivedAt: null })],
      query: "build MacBook",
      matchedByHost: false,
      fallbackTitle: "Agent",
      open: vi.fn(),
    });
    expect(rows.map(({ serverId }) => serverId)).toEqual(["MacBook"]);
  });
});
