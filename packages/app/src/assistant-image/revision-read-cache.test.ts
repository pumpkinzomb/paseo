import type {
  ConditionalFileReadResult,
  FileReadResult,
} from "@getpaseo/client/internal/daemon-client";
import { describe, expect, it, vi } from "vitest";
import { createRevisionImageReadCache } from "./revision-read-cache";

const file = (revision?: string, byte = 7): FileReadResult => ({
  kind: "image",
  path: "plot.png",
  mime: "image/png",
  size: 1,
  bytes: new Uint8Array([byte]),
  modifiedAt: "2026-12-13T05:00:00Z",
  revision,
});
const modified = (data = file("rev-a")): ConditionalFileReadResult => ({
  status: "modified",
  ...data,
});
const unchanged = (revision: string): ConditionalFileReadResult => ({
  status: "not_modified",
  path: "plot.png",
  mime: "image/png",
  kind: "image",
  size: 1,
  modifiedAt: "2026-12-13T05:00:00Z",
  revision,
});

describe("workspace image revision reads", () => {
  it("coalesces an in-flight read and uses confirmed bytes only after a later validation", async () => {
    let resolveInitial!: (value: ConditionalFileReadResult) => void;
    const readFileConditional = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveInitial = resolve; }))
      .mockResolvedValueOnce(unchanged("rev-a"))
      .mockResolvedValueOnce(modified(file("rev-b", 9)));
    const client = { readFile: vi.fn(), readFileConditional };
    const cache = createRevisionImageReadCache();
    const first = cache.read(client, "/repo", "plot.png", "mini");
    const second = cache.read(client, "/repo", "plot.png", "mini");
    expect(first).toBe(second);
    expect(readFileConditional).toHaveBeenCalledTimes(1);
    resolveInitial(modified());
    const firstFile = await first;
    expect(await cache.read(client, "/repo", "plot.png", "mini")).toBe(firstFile);
    expect(readFileConditional).toHaveBeenNthCalledWith(2, "/repo", "plot.png", {
      ifRevision: "rev-a",
    });
    expect((await cache.read(client, "/repo", "plot.png", "mini")).bytes[0]).toBe(9);
    expect(client.readFile).not.toHaveBeenCalled();
  });

  it("separates authenticated clients, hosts, roots and full paths", async () => {
    const readFileConditional = vi.fn().mockResolvedValue(modified());
    const client = { readFile: vi.fn(), readFileConditional };
    const otherClient = { ...client };
    const cache = createRevisionImageReadCache();
    await cache.read(client, "/repo", "plot.png", "mini");
    await cache.read(client, "/repo", "plot.png", "book");
    await cache.read(client, "/repo:sub", "plot.png", "mini");
    await cache.read(client, "/repo", "sub/plot.png", "mini");
    await cache.read(otherClient, "/repo", "plot.png", "mini");
    expect(readFileConditional.mock.calls.map((call) => call.length)).toEqual([2, 2, 2, 2, 2]);
  });

  it("never returns bytes from cache if permission is denied or revision is not confirmed", async () => {
    const client = {
      readFile: vi.fn().mockResolvedValue(file(undefined, 8)),
      readFileConditional: vi.fn()
        .mockResolvedValueOnce(modified())
        .mockRejectedValueOnce(new Error("File access denied"))
        .mockResolvedValueOnce(unchanged("unexpected")),
    };
    const cache = createRevisionImageReadCache();
    await cache.read(client, "/repo", "plot.png", "mini");
    await expect(cache.read(client, "/repo", "plot.png", "mini")).rejects.toThrow("denied");
    expect(client.readFile).not.toHaveBeenCalled();
    expect((await cache.read(client, "/repo", "plot.png", "mini")).bytes[0]).toBe(8);
    expect(client.readFileConditional).toHaveBeenNthCalledWith(3, "/repo", "plot.png");
  });

  it("does not cache transfers without revision proof or transfers that exceed the byte budget", async () => {
    const client = {
      readFile: vi.fn(),
      readFileConditional: vi.fn()
        .mockResolvedValueOnce(modified(file()))
        .mockResolvedValue(modified({ ...file("rev-b"), bytes: new Uint8Array(2), size: 2 })),
    };
    const cache = createRevisionImageReadCache({ maxBytes: 1 });
    for (let repeat = 0; repeat < 3; repeat++) await cache.read(client, "/repo", "plot.png");
    expect(client.readFileConditional.mock.calls.map((call) => call.length)).toEqual([2, 2, 2]);
  });
});
