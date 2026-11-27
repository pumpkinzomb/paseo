import { expect, test, vi } from "vitest";
import { drainOwnedCodexBackground } from "./installed-update-background.js";

function setup(initial: string[], extraThread = false) {
  const ids = new Set(initial);
  const request = vi.fn(async (method: string, params: unknown) => {
    if (method === "thread/loaded/list")
      return { data: extraThread ? ["owned", "foreign"] : ["owned"] };
    if (method === "thread/backgroundTerminals/list")
      return {
        data: [...ids].map((processId) => ({ processId, command: "fixture-not-run" })),
        nextCursor: null,
      };
    if (method === "thread/backgroundTerminals/terminate") {
      expect(params).toMatchObject({ threadId: "owned" });
      const id = (params as { processId: string }).processId;
      if (id === "21") ids.add("22"); // late arrival after the first terminate
      return { terminated: ids.delete(id) };
    }
    throw Error("unexpected request");
  });
  return { request, ids };
}

test("after foreground has stopped, stops owned shell and verifies late addition too", async () => {
  const { request, ids } = setup(["21"]);
  await expect(drainOwnedCodexBackground({ request }, "owned", () => {})).resolves.toBe("ready");
  expect([...ids]).toEqual([]);
  const stops = request.mock.calls.filter(([name]) => name.endsWith("/terminate"));
  expect(stops.map(([, payload]) => payload)).toEqual([
    { threadId: "owned", processId: "21" },
    { threadId: "owned", processId: "22" },
  ]);
});

test("unknown loaded native thread prevents every mutation", async () => {
  const { request, ids } = setup(["21"], true);
  await expect(drainOwnedCodexBackground({ request }, "owned", () => {})).resolves.toBe("blocked");
  expect([...ids]).toEqual(["21"]);
  expect(request).toHaveBeenCalledTimes(1);
});

test("revoked update fence before mutation performs no stop", async () => {
  const { request, ids } = setup(["21"]);
  let check = 0;
  await expect(
    drainOwnedCodexBackground({ request }, "owned", () => {
      if (++check === 5) throw Error("revoked");
    }),
  ).resolves.toBe("blocked");
  expect([...ids]).toEqual(["21"]);
  expect(request.mock.calls.every(([name]) => !name.endsWith("/terminate"))).toBe(true);
});

test("a foreign thread appearing just before the stop keeps the owned shell untouched", async () => {
  const f = setup(["21"]);
  let loadedReads = 0;
  await expect(
    drainOwnedCodexBackground(
      {
        request: async (method, params) => {
          if (method === "thread/loaded/list" && ++loadedReads === 2)
            return { data: ["owned", "foreign-late"] };
          return f.request(method, params);
        },
      },
      "owned",
      () => {},
    ),
  ).resolves.toBe("blocked");
  expect([...f.ids]).toEqual(["21"]);
  expect(f.request.mock.calls.every(([name]) => !name.endsWith("/terminate"))).toBe(true);
});
