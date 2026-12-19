import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assistantWorkspaceDirectory } from "../default-assistant/index.js";
import { expect, test } from "vitest";
import {
  OwnerMemory,
  isPersonalMemoryLead,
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
    expect(await ownerMemory.lastChangedAt()).toBeUndefined();
    await expect(ownerMemory.apply({ kind: "read" }, () => false)).rejects.toThrow(/owner/);
    const first = await ownerMemory.apply(
      { kind: "save", key: "Ｓｔｙｌｅ", text: "short" },
      authorize,
    );
    expect(first.revision).toBe(1);
    const firstDate = (await stat(join(home, "personal-memory-v1.json"))).mtime.toISOString();
    expect(await ownerMemory.lastChangedAt()).toBe(firstDate);
    first.entries[0].text = "mutated outside";
    expect((await ownerMemory.read()).entries[0].text).toBe("short");
    const same = await ownerMemory.apply({ kind: "save", key: "STYLE", text: "short" }, authorize);
    expect(same.revision).toBe(1);
    expect(await ownerMemory.lastChangedAt()).toBe(firstDate);
    const concurrently = await Promise.allSettled([
      ownerMemory.apply(
        { kind: "save", key: "style", text: "now detailed", revision: 1 },
        authorize,
      ),
      ownerMemory.apply({ kind: "remove", key: "style", revision: 1 }, authorize),
    ]);
    expect(concurrently.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    const loaded = await new OwnerMemory(home).read();
    expect(loaded.entries).toMatchObject([{ key: "style", text: "now detailed" }]);
    if (process.platform !== "win32")
      expect((await stat(join(home, "personal-memory-v1.json"))).mode & 0o777).toBe(0o600);
    await expect(
      ownerMemory.apply(
        { kind: "save", key: "token", text: "sk-012345678901234567890" },
        authorize,
      ),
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
  const context = String(withOwnerMemory(raw, { revision: 6, enabled: true, entries }, raw));
  expect(context.length - raw.length).toBeLessThan(3200);
  expect(context).toContain("Relevant preference");
  expect(stripOwnerMemory(context)).toBe(raw);
  const disabled = String(withOwnerMemory(raw, { revision: 7, enabled: false, entries }, raw));
  expect(disabled).toContain('"entries":[]');
  expect(disabled).not.toContain("Relevant preference");
  expect(stripOwnerMemory(disabled)).toBe(raw);
});

test("recognizes a specific durable preference and never persists dialogue, credentials, transient asks or ambiguous choices", () => {
  expect(inferAutomaticOwnerPreferences("앞으로 답변은 짧게, 결론부터 알려줘")).toEqual([
    {
      key: "Reply structure",
      text: "답변은 결론이나 요점부터 알려주는 방식을 선호해요.",
      variant: "Prefer the conclusion or key point first.",
    },
    {
      key: "Reply length",
      text: "기본적으로 짧고 간결한 답변을 선호해요.",
      variant: "Prefer brief and concise replies by default.",
    },
  ]);
  expect(inferAutomaticOwnerPreferences("I generally prefer concise replies.")).toEqual([
    {
      key: "Reply length",
      text: "Prefer brief and concise replies by default.",
      variant: "Prefer brief and concise replies by default.",
    },
  ]);
  for (const message of [
    "이번 답변은 짧게 해줘",
    "앞으로 이 프로젝트만 짧게 답변해 줘",
    "앞으로 비밀번호 설명은 짧게 해줘",
    "앞으로 한국어로 답변해 줄 수 있어?",
    "앞으로 한국어로 답변하지만 영어로 답변할 것",
    "I don't prefer concise replies",
    "나는 짧게 일하는 편이야",
    "앞으로 짧게 답변해줘. 오늘만.",
    "앞으로 짧게 답변해줘\n비밀 노트",
    "앞으로 짧게 답변하는 건 싫어",
  ])
    expect(inferAutomaticOwnerPreferences(message), message).toEqual([]);
});

test("personal memory keeps a private candidate until corroborated and consolidated", async () => {
  const home = await mkdtemp(join(tmpdir(), "neko-owner-auto-memory-"));
  try {
    let now = Date.parse("2026-12-04T10:00:00Z");
    const auth = () => true;
    const memory = new OwnerMemory(home, () => now);
    const a = { agentId: "lead1", messageId: "message1" };
    const b = { agentId: "lead2", messageId: "message2" };
    await memory.captureFromConversation("I prefer concise replies.", () => false, a);
    await memory.captureFromConversation("I prefer concise replies.", auth, a);
    await memory.captureFromConversation("I prefer concise replies.", auth, a);
    expect(await memory.consolidateCandidates("compaction", auth, "lead1")).toBe(0);
    expect((await memory.read()).entries).toEqual([]);
    const restored = new OwnerMemory(home, () => now);
    await restored.captureFromConversation("짧은 답변이 좋아", auth, b);
    expect((await restored.read()).entries).toEqual([]);
    expect(await restored.consolidateCandidates("compaction", auth, "irrelevant")).toBe(0);
    expect(await restored.consolidateCandidates("compaction", auth, "lead2")).toBe(1);
    expect((await restored.read()).entries).toMatchObject([
      { key: "Reply length", source: { kind: "conversation", ...b } },
    ]);
    const beforeRemove = await restored.read();
    await restored.apply(
      { kind: "remove", key: "Reply length", revision: beforeRemove.revision },
      auth,
    );
    expect(await restored.consolidateCandidates("retrospective", auth)).toBe(0);
    expect((await restored.read()).entries).toEqual([]);

    await restored.apply(
      { kind: "save", key: "Default reply language", text: "Manual language entry" },
      auth,
    );
    await restored.captureFromConversation("By default reply in Korean.", auth, a);
    await restored.captureFromConversation("By default reply in Korean.", auth, b);
    await restored.captureFromConversation("I prefer a polite tone.", auth, a);
    await restored.captureFromConversation("I prefer a casual tone.", auth, b);
    expect(await restored.consolidateCandidates("retrospective", auth)).toBe(0);
    expect((await restored.read()).entries).toMatchObject([
      {
        key: "Default reply language",
        text: "Manual language entry",
        source: { kind: "settings" },
      },
    ]);

    await restored.apply({ kind: "toggle", enabled: false }, auth);
    await restored.forgetCandidates(auth);
    await restored.captureFromConversation("I prefer concise replies.", auth, a);
    await restored.apply({ kind: "toggle", enabled: true }, auth);
    await restored.captureFromConversation("I prefer concise replies.", auth, b);
    expect(await restored.consolidateCandidates("compaction", auth, "lead2")).toBe(0);
    now += 21 * 60_000;
    await restored.captureFromConversation("I prefer concise replies.", auth, {
      ...b,
      messageId: "new-later",
    });
    // Daily reviews are throttled even when there is new evidence.
    expect(await restored.consolidateCandidates("retrospective", auth)).toBe(0);
    now += 24 * 60 * 60_000;
    expect(await restored.consolidateCandidates("retrospective", auth)).toBe(1);
    expect((await restored.read()).entries.map((item) => item.key)).toEqual([
      "Default reply language",
      "Reply length",
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("personal memory follows both home layouts but stays out of other hosts, workers and nested projects", () => {
  const gitRoot = join(tmpdir(), "workspace", "repo");
  const home = join(gitRoot, ".dev", "home");
  const labels = { "paseo.role": "assistant" };
  for (const root of [gitRoot, null]) {
    const cwd = assistantWorkspaceDirectory({
      paseoHome: home,
      requestKey: "personal",
      gitRoot: root,
    });
    expect(isPersonalMemoryLead(home, { cwd, labels })).toBe(true);
    expect(isPersonalMemoryLead(home + "-other", { cwd, labels })).toBe(false);
    expect(isPersonalMemoryLead(home, { cwd: join(cwd, "project"), labels })).toBe(false);
    expect(isPersonalMemoryLead(home, { cwd, labels, owner: "worker" })).toBe(false);
    expect(
      isPersonalMemoryLead(home, { cwd, labels: { ...labels, "paseo.parent-agent-id": "parent" } }),
    ).toBe(false);
  }
});
