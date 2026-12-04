import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  OwnerMemory,
  inferAutomaticOwnerPreferences,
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

test("recognizes a specific durable preference and never persists dialogue, credentials, transient asks or ambiguous choices", () => {
  expect(inferAutomaticOwnerPreferences("앞으로 답변은 짧게, 결론부터 알려줘")).toEqual([
    { key: "Reply structure", text: "답변은 결론이나 요점부터 알려주는 방식을 선호해요." },
    { key: "Reply length", text: "기본적으로 짧고 간결한 답변을 선호해요." },
  ]);
  expect(inferAutomaticOwnerPreferences("I generally prefer concise replies.")).toEqual([
    { key: "Reply length", text: "Prefer brief and concise replies by default." },
  ]);
  for (const message of [
    "이번 답변은 짧게 해줘", "앞으로 이 프로젝트만 짧게 답변해 줘",
    "앞으로 비밀번호 설명은 짧게 해줘", "앞으로 한국어로 답변해 줄 수 있어?",
    "앞으로 한국어로 답변하지만 영어로 답변할 것", "I don't prefer concise replies",
    "나는 짧게 일하는 편이야", "앞으로 짧게 답변해줘. 오늘만.",
    "앞으로 짧게 답변해줘\n비밀 노트", "앞으로 짧게 답변하는 건 싫어",
  ]) expect(inferAutomaticOwnerPreferences(message), message).toEqual([]);
});

test("automatic capture respects pause, ownership, deduplication and an existing manual entry", async () => {
  const home = await mkdtemp(join(tmpdir(), "neko-owner-auto-memory-"));
  try {
    const memory = new OwnerMemory(home);
    const auth = () => true;
    const source = { agentId: "lead1", messageId: "message1" };
    await memory.captureFromConversation("I prefer concise replies.", () => false, source);
    expect((await memory.read()).entries).toEqual([]);
    await memory.apply({ kind: "save", key: "Reply length", text: "Use the level of detail I ask for." }, auth);
    await memory.captureFromConversation("I prefer concise replies.", auth, source);
    expect((await memory.read()).entries).toHaveLength(1);
    expect((await memory.read()).entries[0].text).toBe("Use the level of detail I ask for.");
    await memory.captureFromConversation("By default reply in Korean.", auth, source);
    const learned = await memory.read();
    expect(learned.entries).toMatchObject([
      { key: "Reply length", source: { kind: "settings" } },
      { key: "Default reply language", source: { kind: "conversation", ...source } },
    ]);
    await memory.captureFromConversation("By default reply in Korean.", auth, source);
    expect((await memory.read()).revision).toBe(learned.revision);
    await memory.apply({kind:"toggle", enabled:false}, auth);
    await memory.captureFromConversation("I prefer a polite tone.", auth, source);
    expect((await new OwnerMemory(home).read()).entries).toEqual(learned.entries);
  } finally {
    await rm(home,{recursive:true,force:true});
  }
});
