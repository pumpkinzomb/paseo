import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test, vi } from "vitest";
import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import { ProactiveSuggestions, recognizeOwnerCue } from "./proactive-suggestions.js";

const nowDate = () => new Date(2026, 11, 4, 10).getTime();
const tomorrow = new Date(2026, 11, 5, 23, 59, 59, 999).getTime();
const auth = () => true;
const createFixture = async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-proactive-test-"));
  let now = nowDate();
  let memory: OwnerMemorySnapshot = { revision: 0, enabled: true, entries: [] };
  const rows: Pick<PersistedWorkspaceRecord, "workspaceId" | "projectId" | "title" |
    "displayName" | "taskCompletion" | "workspacePurpose" | "archivedAt">[] = [];
  const workspaces = vi.fn(async () => rows);
  const discover = vi.fn(async () => [{
    title: "초기 스타트업 IR 피칭 참가기업 모집", id: "179929", topic: "ir" as const,
    url: "https://www.k-startup.go.kr/web/contents/bizpbanc-ongoing.do?schM=view&pbancSn=179929&pbancEndYn=N",
    dueDate: "2026-12-10", expiresAt: now + 6 * 86_400_000, checkedAt: now,
  }]);
  const make = () => new ProactiveSuggestions({
    home, now: () => now, memory: async () => memory, workspaces, discover,
  });
  const engine = make();
  return { home, engine, make, rows, workspaces, discover, day: () => { now += 86_400_000; },
    setMemory: (value: OwnerMemorySnapshot) => { memory = value; } };
};

test("recognizes clear Korean and English commitments without interpreting quotes, requests or invalid dates", () => {
  expect(recognizeOwnerCue("지원사업 신청 2026-12-05까지 해야 해", nowDate()))
    .toMatchObject({ kind: "pending", due: tomorrow, topic: "지원사업신청" });
  expect(recognizeOwnerCue("지원사업 신청 내일까지 해야 해", nowDate()))
    .toMatchObject({ kind: "pending", due: tomorrow, topic: "지원사업신청" });
  expect(recognizeOwnerCue("I need to submit the revised plan by tomorrow", nowDate()))
    .toMatchObject({ kind: "pending", due: tomorrow });
  expect(recognizeOwnerCue("지원사업 신청 완료했어", nowDate()))
    .toMatchObject({ kind: "closed", topic: "지원사업신청" });
  for (const text of [
    "지원사업 신청 2026-12-05까지 해야 해?",
    "지원사업 신청 2026-02-31까지 해야 해",
    "승인이 나면 가능하면 내일까지 신청해야 해",
    "보고서 준비 내일까지 해야 해 token: abc",
    "/memory save x = 보고서 제출 내일까지 해야 해",
    "보고서 준비해야 해",
    "보고서 준비 내일까지 해야 해 https://example.invalid",
  ]) expect(recognizeOwnerCue(text, nowDate()), text).toBeNull();
});

test("does not scan until opted in, then reasons from a new direct commitment and clears it on completion", async () => {
  const f = await createFixture();
  try {
    await f.engine.note("지원사업 신청 내일까지 해야 해", { agentId: "private" }, auth);
    await f.engine.tick();
    expect(f.workspaces).not.toHaveBeenCalled();
    expect(await f.engine.state(auth, true)).toEqual({ enabled: false, publicEnabled: false, revision: 0, current: null });
    await expect(f.engine.toggle(true, 0, () => false)).rejects.toThrow(/authority/i);
    await f.engine.toggle(true, 0, auth);
    await f.engine.note("지원사업 신청 내일까지 해야 해", { agentId: "private", messageId: "reference" }, auth);
    expect((await f.engine.state(auth, true)).current).toMatchObject({
      dueDate: "2026-12-05", reason: "deadline",
      source: { kind: "conversation", agentId: "private", messageId: "reference" },
    });
    expect((await f.engine.state(auth, false)).current).toBeNull();
    await f.engine.note("지원사업 신청 완료했어", { agentId: "private" }, auth);
    expect((await f.engine.state(auth, true)).current).toBeNull();
    expect(await readFile(join(f.home, "proactive-suggestions-v1.json"), "utf8")).not.toContain("지원사업");
  } finally {
    await f.engine.close();
    await rm(f.home, { recursive: true, force: true });
  }
});

test("anchors relative memory to the saved date and does not re-offer dismissed items after restart", async () => {
  const f = await createFixture();
  let restarted: ProactiveSuggestions | undefined;
  try {
    f.setMemory({ revision: 1, enabled: true, entries: [{
      key: "지원 일정", text: "지원사업 신청 내일까지 해야 해",
      updatedAt: new Date(nowDate()).toISOString(), source: { kind: "settings" },
    }] });
    f.day();
    await f.engine.toggle(true, 0, auth);
    const shown = await f.engine.state(auth, true);
    expect(shown.current).toMatchObject({
      dueDate: "2026-12-05", source: { kind: "memory", key: "지원 일정" },
    });
    await f.engine.dismiss(shown.current!.id, shown.revision, auth);
    await f.engine.close();
    restarted = f.make();
    await restarted.tick();
    expect((await restarted.state(auth, true)).current).toBeNull();
  } finally {
    await f.engine.close();
    await restarted?.close();
    await rm(f.home, { recursive: true, force: true });
  }
});

test("uses current blocked project evidence, skips completed work, and suppresses resolved recommendations", async () => {
  const f = await createFixture();
  try {
    const completion = (state: "blocked" | "retired") => ({
      state, task: { id: state, updatedAt: new Date(nowDate()).toISOString() },
    } as NonNullable<PersistedWorkspaceRecord["taskCompletion"]>);
    f.rows.push(
      { workspaceId: "old", projectId: "project", displayName: "Finished", title: null, workspacePurpose: "task", taskCompletion: completion("retired") },
      { workspaceId: "active", projectId: "project", displayName: "API review", title: null, workspacePurpose: "task", taskCompletion: completion("blocked") },
    );
    await f.engine.toggle(true, 0, auth);
    expect((await f.engine.state(auth, true)).current).toMatchObject({
      title: "API review", reason: "blocked", source: { kind: "workspace", workspaceId: "active" },
    });
    f.rows[1]!.taskCompletion = completion("retired");
    await f.engine.tick();
    expect((await f.engine.state(auth, true)).current).toBeNull();
  } finally {
    await f.engine.close();
    await rm(f.home, { recursive: true, force: true });
  }
});

test("finds a public opportunity independently of mail or a preconfigured goal, only after opt-in", async () => {
  const f = await createFixture();
  try {
    await f.engine.toggle(true, 0, auth);
    expect(f.discover).not.toHaveBeenCalled();
    // A prior personal conversation is not re-read after a user enables public discovery.
    await f.engine.note("IR 피드백 받을 곳 알아봐야 해", { agentId: "lead" }, auth);
    expect(f.discover).not.toHaveBeenCalled();
    const enabled = await f.engine.state(auth, true);
    await f.engine.togglePublic(true, enabled.revision, auth);
    await f.engine.tick();
    expect(f.discover).not.toHaveBeenCalled();
    await f.engine.note("투자 상담과 IR 피드백 받을 곳 알아봐야 해", { agentId: "lead" }, auth);
    const found = await f.engine.state(auth, true);
    expect(found.current).toMatchObject({
      reason: "public-opportunity", source: { kind: "official-kstartup", topic: "ir" },
    });
    expect(f.discover).toHaveBeenCalledExactlyOnceWith(["ir", "funding"], nowDate(), expect.any(AbortSignal));
    await f.engine.tick();
    expect(f.discover).toHaveBeenCalledTimes(1);
    await f.engine.note("IR 추천은 알려주지 마", { agentId: "lead" }, auth);
    expect((await f.engine.state(auth, true)).current).toBeNull();
    const stored = await readFile(join(f.home, "proactive-suggestions-v1.json"), "utf8");
    expect(stored).not.toContain("피드백 받을 곳");
  } finally {
    await f.engine.close();
    await rm(f.home, { recursive: true, force: true });
  }
});
