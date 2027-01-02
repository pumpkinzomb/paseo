import { memoryTokens, memoryTokenBudget } from "./memory-budget.js";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { readFile, stat, writeFile } from "node:fs/promises";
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
  const home = await createTempDir("neko-owner-memory-", { cleanup: "manual" });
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
    await removeTempDir(home);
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
  expect(memoryTokens(context.slice(0, -raw.length))).toBeLessThanOrEqual(memoryTokenBudget());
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

test("personal memory keeps an explicit preference from the first authorized statement", async () => {
  const home = await createTempDir("neko-owner-auto-memory-", { cleanup: "manual" });
  try {
    let now = Date.parse("2026-12-04T10:00:00Z");
    const auth = () => true;
    const memory = new OwnerMemory(home, () => now);
    const a = { agentId: "lead1", messageId: "message1" };
    const b = { agentId: "lead2", messageId: "message2" };
    await memory.captureFromConversation("I prefer concise replies.", () => false, a);
    await memory.captureFromConversation("I prefer concise replies.", auth, a);
    await memory.captureFromConversation("I prefer concise replies.", auth, a);
    expect(await memory.consolidateCandidates("compaction", auth, "lead1")).toBe(1);
    expect((await memory.read()).entries).toHaveLength(1);
    const restored = new OwnerMemory(home, () => now);
    await restored.captureFromConversation("짧은 답변이 좋아", auth, b);
    expect((await restored.read()).entries).toHaveLength(1);
    expect(await restored.consolidateCandidates("compaction", auth, "irrelevant")).toBe(0);
    expect(await restored.consolidateCandidates("compaction", auth, "lead2")).toBe(0);
    expect((await restored.read()).entries).toMatchObject([
      { key: "Reply length", source: { kind: "conversation", ...a } },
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
    expect(await restored.consolidateCandidates("compaction", auth, "lead2")).toBe(1);
    now += 21 * 60_000;
    await restored.captureFromConversation("I prefer concise replies.", auth, {
      ...b,
      messageId: "new-later",
    });
    // Daily reviews are throttled even when there is new evidence.
    expect(await restored.consolidateCandidates("retrospective", auth)).toBe(0);
    now += 24 * 60 * 60_000;
    expect(await restored.consolidateCandidates("retrospective", auth)).toBe(0);
    expect((await restored.read()).entries.map((item) => item.key)).toEqual([
      "Default reply language",
      "Reply length",
    ]);
  } finally {
    await removeTempDir(home);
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

test("independent memory persists across restarts and learns from distinct requests without waiting for compaction", async () => {
  const home = await createTempDir("neko-conversation-", { cleanup: "manual" });
  try {
    const first = new OwnerMemory(home);
    const lead = first.forConversation("anchor");
    const active = () => true;
    const record = (memory: OwnerMemory, messageId: string) =>
      memory.captureFromConversation("앞으로 머지 전에 테스트 해줘", active, {
        agentId: "segment",
        messageId,
      });
    expect(await record(lead, "one")).toBe(true);
    expect(await record(lead, "one")).toBe(false);
    expect(await lead.consolidateCandidates("conversation", active)).toBe(1);
    const resumed = new OwnerMemory(home).forConversation("anchor");
    expect((await resumed.context([])).pending).toBe(0);
    await record(resumed, "two");
    expect(await resumed.consolidateCandidates("conversation", active)).toBe(0);
    expect((await resumed.read()).entries[0]?.key).toBe("Regression checks");
    expect((await first.read()).entries).toEqual([]);
    expect((await first.forConversation("other").read()).entries).toEqual([]);
    await resumed.apply({ kind: "toggle", enabled: false, revision: 1 }, active);
    expect(await record(resumed, "three")).toBe(false);
    expect(inferAutomaticOwnerPreferences("앞으로 머지 전에 테스트 하지마")).toEqual([]);
  } finally {
    await removeTempDir(home);
  }
});

test("repeating a subject across restarts and provider handoff never promotes it to a fact", async () => {
  const home = await createTempDir("ordinary-memory-");
  let now = Date.now();
  const notebook = () => new OwnerMemory(home, () => now).forConversation("logical-lead");
  const auth = () => true;
  const send = async (text: string, id: string, agentId = "before") => {
    const store = notebook();
    if (await store.captureFromConversation(text, auth, { agentId, messageId: id }))
      await store.consolidateCandidates("conversation", auth, agentId);
  };
  await send("타임라인이 갑자기 끊기는데?", "1");
  await send("타임라인에서 영상이 끊기는 이유가 뭘까?", "2");
  await send("타임라인을 조금 더 늘려볼까?", "3");
  expect((await notebook().read()).entries).toHaveLength(0);
  now += 21 * 60000;
  await send("타임라인을 조금 더 늘려볼까?", "4");
  await send("타임라인에 비밀번호 저장", "5");
  await send("타임라인을 새로 만들어볼까?", "1");
  expect((await notebook().read()).entries).toHaveLength(0);
  await send("타임라인을 다시 확인할래?", "6", "after");
  const store = notebook();
  const saved = await store.read();
  expect(saved.entries).toEqual([]);
  expect(withOwnerMemory("확인", saved, "타임라인")).not.toContain("Topic · timeline");
  await send("타임라인은 이제 괜찮아?", "7");
  expect((await notebook().read()).entries).toHaveLength(0);
});

test("a long conversation stores neither repeated keywords nor contradictory preferences", async () => {
  const home = await createTempDir("conversation-topics-");
  let now = Date.now();
  const memory = new OwnerMemory(home, () => now).forConversation("thread");
  const active = () => true;
  const messages = [
    "병합이 끝난 건가?",
    "머지를 확인해줘",
    "Can we merge?",
    "렌더링에 얼마나 걸려?",
    "렌더는 괜찮아?",
    "Check rendering again",
  ];
  for (let index = 0; index < 160; index++) {
    now += 60_000;
    const message =
      messages[index % messages.length] +
      " " +
      String.fromCharCode(97 + Math.floor(index / 26)) +
      String.fromCharCode(97 + (index % 26));
    if (
      await memory.captureFromConversation(message, active, {
        agentId: "a",
        messageId: String(index),
      })
    )
      await memory.consolidateCandidates("conversation", active);
  }
  const snapshot = await memory.read();
  expect(snapshot.entries).toEqual([]);
  expect(withOwnerMemory("계속", snapshot, "병합을 계속하자")).not.toContain("Topic · ");
  const revision = snapshot.revision;
  await memory.captureFromConversation("짧은 답변이 좋아", active, {
    agentId: "a",
    messageId: "short",
  });
  await memory.captureFromConversation("자세한 설명이 좋아", active, {
    agentId: "a",
    messageId: "long",
  });
  expect(await memory.consolidateCandidates("conversation", active)).toBe(0);
  expect((await memory.read()).revision).toBe(revision);
});

test("ordinary repeated profile facts survive restart, credential values never enter notes, evidence or injected context", async () => {
  const home = await createTempDir("private-memory-");
  const memory = new OwnerMemory(home);
  const auth = () => true;
  const secret = "ExamplePrivateValue";
  const messages = [
    "나는 React 웹 개발자야",
    "저는 React 웹 개발자입니다",
    "배포 키는 키체인에 저장해. 사용 전 내 확인이 필요해",
    "배포 키는 키체인에 보관하고 사용 전 승인받아. API 키=" + secret,
    "비밀번호는 " + secret,
    "비밀번호는 " + secret,
  ];
  for (const [index, message] of messages.entries()) {
    if (
      await memory.captureFromConversation(message, auth, {
        agentId: "a",
        messageId: String(index),
      })
    )
      await memory.consolidateCandidates("conversation", auth);
  }
  const snapshot = await new OwnerMemory(home).read();
  expect(snapshot.entries.map((e) => e.key)).toEqual(["Occupation", "Deployment storage location"]);
  expect(snapshot.entries[1]?.text).toContain("Keychain");
  expect(snapshot.entries[1]?.text).toContain("확인");
  const prompt = withOwnerMemory("내 직업은?", snapshot, "직업");
  expect(prompt).toContain("React 웹 개발자");
  expect(prompt).not.toContain(secret);
  for (const name of ["personal-memory-v1.json", "personal-memory-candidates-v1.json"])
    expect(await readFile(join(home, name), "utf8")).not.toContain(secret);
  await expect(memory.apply({ kind: "save", key: "API 키", text: secret }, auth)).rejects.toThrow(
    /credential/,
  );
});

test("coordinator can revisit older interests without a forced confirmation or timeline leakage", () => {
  const entry = {
    key: "취미",
    text: "도예를 좋아한다",
    updatedAt: "2010-01-01T00:00:00.000Z",
    source: { kind: "settings" as const },
  };
  const snapshot = { revision: 7, enabled: true, entries: [entry] };
  const insights = [
    {
      key: entry.key,
      strength: "aging" as const,
      evidence: 1,
      lastConfirmed: new Date(2019, 5, 10, 12).getTime(),
      related: [],
    },
  ];
  const raw = "이번 주말에 뭐하지?";
  const prompt = String(withOwnerMemory(raw, snapshot, raw, "Sunny", undefined, insights));
  expect(prompt).toContain(entry.text);
  expect(prompt).toContain('"olderContext":true');
  expect(prompt).toContain('"lastConfirmed":"2019-06-10"');
  expect(prompt).toMatch(/"hostDate":"\d{4}-\d{2}-\d{2}"/);
  const undated = String(withOwnerMemory(raw, snapshot, raw, "Sunny"));
  expect(undated).toContain('"updated":');
  expect(undated).not.toContain('"lastConfirmed":');
  expect(prompt).not.toContain('"needsConfirmation":true');
  expect(stripOwnerMemory(prompt)).toBe(raw);
  expect(
    withOwnerMemory(raw, { ...snapshot, enabled: false }, raw, "Sunny", undefined, insights),
  ).not.toContain(entry.text);
  expect(withOwnerMemory(raw, snapshot, raw, undefined, undefined, insights)).not.toContain(
    entry.text,
  );
});

test("legacy topic candidates never revive on compaction, but a brief stable preference survives", async () => {
  const home = await createTempDir("legacy-keywords-");
  const auth = () => true;
  const now = Date.now();
  await writeFile(
    join(home, "personal-memory-candidates-v1.json"),
    JSON.stringify({
      lastReviewAt: 0,
      topics: [],
      evidence: [1, 2, 3].map((i) => ({
        key: "Topic · 블렌더",
        text: "여러 차례 대화한 주제는 ‘블렌더’입니다.",
        variant: "topic:블렌더",
        agentId: "a",
        messageId: String(i),
        at: now - i * 1000,
      })),
    }),
  );
  const memory = new OwnerMemory(home);
  expect(await memory.consolidateCandidates("compaction", auth, "a")).toBe(0);
  expect((await memory.context(["a"])).pending).toBe(0);
  const persisted = JSON.parse(
    await readFile(join(home, "personal-memory-candidates-v1.json"), "utf8"),
  );
  expect(persisted).not.toHaveProperty("topics");
  expect(persisted.evidence).toEqual([]);
  for (const [i, msg] of ["짧은 답변이 좋아", "짧은 답변을 선호해"].entries())
    await memory.captureFromConversation(msg, auth, { agentId: "a", messageId: "new" + i });
  expect(await memory.consolidateCandidates("conversation", auth)).toBe(1);
  expect((await new OwnerMemory(home).read()).entries.map((e) => e.key)).toEqual(["Reply length"]);
});
