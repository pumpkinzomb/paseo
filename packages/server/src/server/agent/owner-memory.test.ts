import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  OwnerMemory,
  parseOwnerMemoryCommand,
  stripOwnerMemory,
  withOwnerMemory,
} from "./owner-memory.js";

test("durable keyed correction, no duplicate writes, read isolation, and stale edits rejected", async () => {
  const home = await mkdtemp(join(tmpdir(), "neko-owner-memory-"));
  try {
    const ownerMemory = new OwnerMemory(home);
    const authorize = () => true;
    await expect(
      ownerMemory.apply({ kind: "read" }, () => false)
    ).rejects.toThrow(/owner/);
    const first = await ownerMemory.apply(
      { kind: "save", key: "Ｓｔｙｌｅ", text: "short" },
      authorize
    );
    expect(first.revision).toBe(1);
    first.entries[0].text = "mutated outside";
    expect((await ownerMemory.read()).entries[0].text).toBe("short");
    const same = await ownerMemory.apply(
      { kind: "save", key: "STYLE", text: "short" },
      authorize
    );
    expect(same.revision).toBe(1);
    const concurrently = await Promise.allSettled([
      ownerMemory.apply(
        { kind: "save", key: "style", text: "now detailed", revision: 1 },
        authorize
      ),
      ownerMemory.apply(
        { kind: "remove", key: "style", revision: 1 },
        authorize
      ),
    ]);
    expect(concurrently.map(({ status }) => status)).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const loaded = await new OwnerMemory(home).read();
    expect(loaded.entries).toMatchObject([
      { key: "style", text: "now detailed" },
    ]);
    if (process.platform !== "win32")
      expect(
        (await stat(join(home, "personal-memory-v1.json"))).mode & 0o777
      ).toBe(0o600);
    await expect(
      ownerMemory.apply(
        { kind: "save", key: "token", text: "sk-012345678901234567890" },
        authorize
      )
    ).rejects.toThrow(/credential/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("only explicit requests become commands; recall is bounded and an empty update supersedes old data", () => {
  expect(parseOwnerMemoryCommand("지난번엔 짧게 했지?")).toBeNull();
  expect(parseOwnerMemoryCommand("기억해줘: 호칭 = 존댓말")).toEqual({
    key: "호칭",
    text: "존댓말",
  });
  const raw = "A question about 요약";
  const entries = Array.from({ length: 64 }, (_, i) => ({
    key: i === 63 ? "요약" : "Topic " + i,
    text: i === 63 ? "Relevant preference" : "<".repeat(200) + " ".repeat(100),
    source: { kind: "settings" as const },
    updatedAt: "2026-12-04T00:00:00.000Z",
  }));
  const context = String(
    withOwnerMemory(raw, { revision: 6, enabled: true, entries }, raw)
  );
  expect(context.length - raw.length).toBeLessThan(3200);
  expect(context).toContain("Relevant preference");
  expect(stripOwnerMemory(context)).toBe(raw);
  const disabled = String(
    withOwnerMemory(raw, { revision: 7, enabled: false, entries }, raw)
  );
  expect(disabled).toContain('"entries":[]');
  expect(disabled).not.toContain("Relevant preference");
  expect(stripOwnerMemory(disabled)).toBe(raw);
});
