import { resolveRoomLeads, selectRoomLeadAgentIds, selectLeadWork } from "./room-leads";
import { describe, expect, it } from "vitest";
import {
  hasAssistantConversationAliasTab,
  planAssistantConversationNavigation,
} from "./conversation-navigation-plan";
const segment = (agentId: string, workspaceId = "workspace-a") => ({
  agentId,
  workspaceId,
  provider: "codex",
  model: "model",
  createdAt: "2026-11-10T00:00:00Z",
});
describe("logical assistant navigation", () => {
  it("keeps the first segment as the stable tab after provider switches", () => {
    expect(
      planAssistantConversationNavigation({
        logicalId: "logical-a",
        activeAgentId: "claude-b",
        activeWorkspaceId: "workspace-a",
        segments: [segment("codex-a"), segment("claude-b")],
      }),
    ).toEqual({ agentId: "codex-a", workspaceId: "workspace-a", hiddenAgentIds: ["claude-b"] });
  });
  it("does not hide migrated segments in a different workspace", () => {
    expect(
      planAssistantConversationNavigation({
        logicalId: "logical-a",
        activeAgentId: "claude-b",
        activeWorkspaceId: "workspace-b",
        segments: [segment("codex-a"), segment("claude-b", "workspace-b")],
      }).hiddenAgentIds,
    ).toEqual([]);
  });
  it("rejects incomplete metadata rather than navigating to the wrong session", () => {
    expect(() =>
      planAssistantConversationNavigation({
        logicalId: "x",
        activeAgentId: "missing",
        activeWorkspaceId: null,
        segments: [segment("root")],
      }),
    ).toThrow("active segment");
  });
});

describe("restored assistant segment tabs", () => {
  const conversation = {
    logicalId: "logical-a",
    activeAgentId: "codex-b",
    activeWorkspaceId: "workspace-a",
    segments: [segment("claude-a"), segment("codex-b")],
  };
  it("consolidates two provider tabs for one logical conversation", () => {
    expect(hasAssistantConversationAliasTab(conversation, ["claude-a", "codex-b"])).toBe(true);
  });
  it("also repairs a restored active-segment-only tab", () => {
    expect(hasAssistantConversationAliasTab(conversation, ["codex-b"])).toBe(true);
  });
  it("is idempotent after keeping the anchor", () => {
    expect(hasAssistantConversationAliasTab(conversation, ["claude-a"])).toBe(false);
  });
  it("does not consolidate unrelated or migrated tabs", () => {
    expect(hasAssistantConversationAliasTab(conversation, ["other"])).toBe(false);
    expect(
      hasAssistantConversationAliasTab(
        {
          ...conversation,
          activeWorkspaceId: "workspace-b",
          segments: [segment("claude-a"), segment("codex-b", "workspace-b")],
        },
        ["codex-b"],
      ),
    ).toBe(false);
  });
});

describe("room lead directory", () => {
  it("keeps independent leads and consolidates native segments in the same room", async () => {
    const first = {
      logicalId: "a",
      activeAgentId: "claude-a",
      activeWorkspaceId: "workspace-a",
      segments: [segment("codex-a"), segment("claude-a")],
    };
    const second = {
      logicalId: "b",
      activeAgentId: "codex-b",
      activeWorkspaceId: "workspace-a",
      segments: [segment("codex-b")],
    };
    const calls: string[] = [];
    const leads = await resolveRoomLeads(
      "workspace-a",
      ["codex-a", "claude-a", "codex-b"],
      async (id) => {
        calls.push(id);
        return id === "codex-b" ? second : first;
      },
    );
    expect(leads).toEqual([first, second]);
    expect(calls).toEqual(["codex-a", "codex-b"]);
  });
  it("excludes archived and foreign-room anchors", async () => {
    const leads = await resolveRoomLeads("workspace-a", ["old", "foreign"], async (id) => ({
      logicalId: id,
      archivedAt: id === "old" ? "2026-11-01" : null,
      activeAgentId: id,
      activeWorkspaceId: "other",
      segments: [segment(id, "other")],
    }));
    expect(leads).toEqual([]);
  });
  it("fails explicitly rather than projecting unresolved segments as leads", async () => {
    await expect(
      resolveRoomLeads("workspace-a", ["segment"], async () => {
        throw new Error("Disconnected");
      }),
    ).rejects.toThrow("Disconnected");
  });
});

describe("room lead ownership", () => {
  it("uses explicit room IDs, never matching directories, and excludes archived/background leads", () => {
    const lead = { id: "a", workspaceId: "room", labels: { "paseo.role": "assistant" } };
    expect(
      selectRoomLeadAgentIds(
        [
          lead,
          { ...lead, id: "other", workspaceId: "other" },
          { ...lead, id: "hidden", background: true },
          { ...lead, id: "old", archivedAt: new Date() },
        ],
        "room",
      ),
    ).toEqual(["a"]);
  });
  it("does not promote explicitly parented assistants to independent room leads", () => {
    const root = { id: "root", workspaceId: "room", labels: { "paseo.role": "assistant" } };
    const child = {
      ...root,
      id: "child",
      labels: {
        ...root.labels,
        "paseo.parent-agent-id": "parent-in-another-room",
        "paseo.parent-server-id": "other-host",
      },
    };
    expect(selectRoomLeadAgentIds([root, child], "room")).toEqual(["root"]);
  });
  it("groups children of every provider segment with exact parent host authority", () => {
    const conversation = {
      logicalId: "a",
      activeAgentId: "segment",
      activeWorkspaceId: "room",
      segments: [segment("root", "room"), segment("segment", "room")],
    };
    const child = (id: string, parent: string, host = "host") => ({
      id,
      labels: { "paseo.parent-agent-id": parent, "paseo.parent-server-id": host },
    });
    const first = child("first", "root");
    const second = child("second", "segment");
    expect(
      selectLeadWork(
        [
          first,
          second,
          child("foreign", "root", "foreign-host"),
          child("unknown", "unknown"),
          child("root", "root"),
          { ...child("hidden", "root"), background: true },
          { ...child("old", "root"), archivedAt: new Date() },
        ],
        "host",
        conversation,
      ),
    ).toEqual([first, second]);
  });
});

it("intended lead association owns work prepared by another lead without rewriting parent provenance", () => {
  const a = {
    logicalId: "A",
    activeAgentId: "continuation-A",
    activeWorkspaceId: "room",
    segments: [segment("anchor-A", "room"), segment("continuation-A", "room")],
  };
  const b = {
    logicalId: "B",
    activeAgentId: "anchor-B",
    activeWorkspaceId: "room",
    segments: [segment("anchor-B", "room")],
  };
  const child = {
    id: "child",
    workspaceId: "planned",
    labels: { "paseo.parent-agent-id": "continuation-A", "paseo.parent-server-id": "host" },
  };
  const association = {
    serverId: "host",
    roomWorkspaceId: "room",
    logicalId: "B",
    anchorAgentId: "anchor-B",
  };
  const scope = { roomWorkspaceId: "room", associations: new Map([["planned", association]]) };
  expect(selectLeadWork([child], "host", a, scope)).toEqual([]);
  expect(selectLeadWork([child], "host", b, scope)).toEqual([child]);
  expect(child.labels["paseo.parent-agent-id"]).toBe("continuation-A");
  expect(selectLeadWork([child], "foreign", b, scope)).toEqual([]);
  expect(selectLeadWork([child], "host", b, { ...scope, roomWorkspaceId: "other-room" })).toEqual(
    [],
  );
});

it("uses explicit parentage for shared source helpers while retaining association for unknown parents", () => {
  const a = {
    logicalId: "A",
    activeAgentId: "anchor-A",
    activeWorkspaceId: "room",
    segments: [segment("anchor-A", "room")],
  };
  const b = {
    logicalId: "B",
    activeAgentId: "anchor-B",
    activeWorkspaceId: "room",
    segments: [segment("anchor-B", "room")],
  };
  const helper = {
    id: "helper",
    workspaceId: "source",
    labels: { "paseo.parent-agent-id": "anchor-A", "paseo.parent-server-id": "host" },
  };
  const association = {
    serverId: "host",
    roomWorkspaceId: "room",
    logicalId: "B",
    anchorAgentId: "anchor-B",
  };
  const scope = {
    roomWorkspaceId: "room",
    associations: new Map([["source", association]]),
    sourceWorkspaceIds: new Set(["source"]),
  };
  expect(selectLeadWork([helper], "host", a, scope)).toEqual([helper]);
  expect(selectLeadWork([helper], "host", b, scope)).toEqual([]);
  const oldChild = {
    ...helper,
    id: "old-child",
    labels: { ...helper.labels, "paseo.parent-agent-id": "anchor-B" },
  };
  expect(selectLeadWork([helper, oldChild], "host", a, scope)).toEqual([helper]);
  expect(selectLeadWork([helper, oldChild], "host", b, scope)).toEqual([oldChild]);
  const unknown = { ...helper, labels: {} };
  expect(selectLeadWork([unknown], "host", a, scope)).toEqual([]);
  expect(selectLeadWork([unknown], "host", b, scope)).toEqual([unknown]);
  const foreign = { ...helper, labels: { ...helper.labels, "paseo.parent-server-id": "foreign" } };
  expect(selectLeadWork([foreign], "host", a, scope)).toEqual([]);
  expect(selectLeadWork([foreign], "host", b, scope)).toEqual([]);
  const unavailable = {
    ...helper,
    labels: { ...helper.labels, "paseo.parent-agent-id": "outside-room" },
  };
  expect(selectLeadWork([unavailable], "host", a, scope)).toEqual([]);
  expect(selectLeadWork([unavailable], "host", b, scope)).toEqual([]);
});
