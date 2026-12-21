import { test, expect } from "vitest";
import { mkdtemp, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDownloadSink } from "./download-sink.js";

test("only publish complete ordered downloads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "neko-download-"));
  try {
    const path = join(dir, "video.mp4");
    await writeFile(path, "old");
    const incomplete = await openDownloadSink(path, 3);
    await expect(incomplete.write(1, Buffer.from("x"))).rejects.toThrow();
    await incomplete.write(0, Buffer.from("n"));
    await expect(incomplete.finish()).rejects.toThrow();
    await incomplete.abort();
    expect(await readFile(path, "utf8")).toBe("old");
    const sink = await openDownloadSink(path, 3);
    await sink.write(0, Buffer.from("n"));
    await sink.write(1, Buffer.from("ew"));
    expect(await readFile(path, "utf8")).toBe("old");
    await sink.finish();
    expect(await readFile(path, "utf8")).toBe("new");
    expect(await readdir(dir)).toEqual(["video.mp4"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
