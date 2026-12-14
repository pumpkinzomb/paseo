import { expect, it } from "vitest";
import { selectRoomPromotedLeads } from "./room-leads";

function lead() {
  return { id: "main", workspaceId: "room", labels: { "paseo.role": "assistant" } };
}

function worker() {
  return { id: "same-thread", workspaceId: "task", labels: { "paseo.parent-agent-id": "main" } };
}

it("projects a promoted worker into its existing room without creating a new session", () => {
  const original = worker();
  expect(selectRoomPromotedLeads([lead(), original], "book", "room")).toEqual([]);
  const promoted = { ...original, metadata: { "paseo.coordination-role": "lead" } };
  expect(selectRoomPromotedLeads([lead(), promoted], "book", "room")).toEqual([promoted]);
  expect(selectRoomPromotedLeads([lead(), promoted], "book", "task")).toEqual([]);
  const demoted = { ...promoted, metadata: { "paseo.coordination-role": "worker" } };
  expect(selectRoomPromotedLeads([lead(), demoted], "book", "room")).toEqual([]);
  expect(promoted.id).toBe(original.id);
  expect(promoted.labels).toBe(original.labels);
});

it("does not duplicate canonical, archived, background, or foreign-host sessions", () => {
  const metadata = { "paseo.coordination-role": "lead" };
  const promoted = { ...worker(), metadata };
  const records = [
    { ...lead(), metadata },
    { ...promoted, id: "archived", archivedAt: new Date() },
    { ...promoted, id: "background", background: true },
    {
      ...promoted,
      id: "foreign",
      labels: { ...promoted.labels, "paseo.parent-server-id": "mini" },
    },
  ];
  expect(selectRoomPromotedLeads(records, "book", "room")).toEqual([]);
});
