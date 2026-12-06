import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import {
  parseOwnerProjectLeadCommand,
  projectLeadPair,
  ProjectLeadRequests,
} from "./project-lead-requests.js";

test("an exact owner command identifies direction without executing freeform text", () => {
  expect(parseOwnerProjectLeadCommand("/lead-link supervisor lead-A")).toEqual({
    direction: "supervisor",
    agentId: "lead-A",
  });
  expect(projectLeadPair("self", "lead-A", "supervisor")).toEqual({
    coordinatorId: "lead-A",
    projectLeadId: "self",
  });
  expect(projectLeadPair("self", "lead-A", "subordinate")).toEqual({
    coordinatorId: "self",
    projectLeadId: "lead-A",
  });
  expect(parseOwnerProjectLeadCommand("Say /lead-link supervisor lead-A")).toBeUndefined();
  expect(() =>
    parseOwnerProjectLeadCommand("/lead-link subordinate lead-A and somebody else"),
  ).toThrow();
});

test("pending requests survive reopening; duplicate, foreign, declined and failed actions do not link", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-lead-inbox-"));
  const file = join(directory, "requests.json");
  const ready = async () => false;
  const permitted = () => true;
  const accept = vi.fn(async () => {});
  try {
    const before = new ProjectLeadRequests(file);
    const [first, repeat] = await Promise.all([
      before.request("A", "B", "supervisor", ready),
      before.request("A", "B", "supervisor", ready),
    ]);
    expect(first.created).toBe(true);
    expect(repeat).toMatchObject({ created: false, request: { id: first.request!.id } });
    const id = first.request!.id;
    const store = new ProjectLeadRequests(file);
    expect(await store.list("C")).toEqual([]);
    expect(await store.list("B")).toMatchObject([{ id, coordinatorId: "B", projectLeadId: "A" }]);
    await expect(store.respond("A", id, "accept", permitted, accept)).rejects.toThrow();
    await expect(store.respond("C", id, "decline", permitted, accept)).rejects.toThrow();
    await expect(store.respond("B", id, "withdraw", permitted, accept)).rejects.toThrow();
    await expect(store.respond("B", id, "accept", () => false, accept)).rejects.toThrow();
    await expect(
      store.respond("B", id, "accept", permitted, async () => {
        throw Error("graph changed");
      }),
    ).rejects.toThrow("graph changed");
    expect((await store.list("B")).length).toBe(1);
    expect(await store.respond("B", id, "decline", permitted, accept)).toMatchObject({
      status: "declined",
    });
    expect(accept).not.toHaveBeenCalled();
    expect(await new ProjectLeadRequests(file).list("A")).toEqual([]);
    const next = await store.request("A", "B", "subordinate", ready);
    expect(await store.respond("A", next.request!.id, "withdraw", permitted, accept)).toMatchObject(
      { status: "withdrawn" },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
