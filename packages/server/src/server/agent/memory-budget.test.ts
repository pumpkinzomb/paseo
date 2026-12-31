import { expect, test } from "vitest";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { memoryTokenBudget } from "./memory-budget.js";
import { stripOwnerMemory, withOwnerMemory } from "./owner-memory.js";

const now = new Date().toISOString();
const notebook = (text: string) => ({
  enabled: true,
  revision: 1,
  entries: Array.from({ length: 120 }, (_, i) => ({
    key: "Travel " + i,
    text,
    updatedAt: now,
    source: { kind: "settings" as const },
  })),
});
const raw = "Travel 계획을 이어가자";
const parse = (prompt: string) => JSON.parse(prompt.split("\n")[1]!);
test.each([8192, 100000, 1000000, undefined])(
  "the complete block fits the shared budget for %s",
  (window) => {
    const work = {
      reason: "compaction",
      pressure: false,
      requests: ["Travel 예약 상태를 확인해줘"],
      result: "🧳".repeat(260),
      saved: undefined,
    };
    const hits = Array.from({ length: 12 }, (_, i) => ({
      host: "mini",
      lead: "Lead",
      key: "Trip",
      text: "기록 " + i,
      aging: false,
      score: 1,
      updatedAt: now,
    }));
    const output = String(
      withOwnerMemory(
        raw,
        notebook("일정과 비용 <|endoftext|> 🎒"),
        raw,
        "Sunny",
        undefined,
        undefined,
        hits,
        { at: Date.now(), text: "결정사항".repeat(200) },
        [{ key: "verify", text: "verify status", trial: false }],
        work,
        window,
      ),
    );
    expect(stripOwnerMemory(output)).toBe(raw);
    expect(countTokens(output.slice(0, -raw.length))).toBeLessThanOrEqual(
      memoryTokenBudget(window),
    );
    const data = parse(output);
    expect(data.work.requests).toEqual(work.requests);
    expect(data.entries.length).toBeGreaterThan(0);
    if (!window || window < 128000) expect(data.entries.length).toBeLessThan(120);
    if (data.references) expect(data.referencePolicy).toBeTruthy();
    expect(data.workPolicy).toBeTruthy();
  },
);
test("token density controls selection, and a long note cannot starve a shorter match", () => {
  const count = (text: string) =>
    parse(String(withOwnerMemory(raw, notebook(text), raw))).entries.length;
  expect(count("a".repeat(80))).toBeGreaterThan(count("🎯".repeat(40)));
  const memory = notebook("🎯".repeat(300));
  memory.entries[119]!.text = "short";
  const value = String(
    withOwnerMemory(
      raw,
      memory,
      raw,
      undefined,
      undefined,
      undefined,
      [],
      undefined,
      undefined,
      undefined,
      8192,
    ),
  );
  expect(value).toContain('"short"');
  expect(value).not.toContain("🎯");
});
test("counts only the memory envelope, preserves a long user input and skips impossible budgets", () => {
  const prompt = "가".repeat(5000);
  expect(stripOwnerMemory(String(withOwnerMemory(prompt, notebook("항공"), raw)))).toBe(prompt);
  expect(
    withOwnerMemory(
      prompt,
      notebook("항공"),
      raw,
      undefined,
      undefined,
      undefined,
      [],
      undefined,
      undefined,
      undefined,
      256,
    ),
  ).toBe(prompt);
});

test.each([
  [128000, 2000, 4000, 6000],
  [256000, 4000, 8000, 12000],
  [512000, 8000, 16000, 24000],
  [1000000, 8000, 16000, 32000],
  [undefined, 1024, 2048, 3072],
  [1024, 128, 128, 128],
] as const)("scales by current role for window %s", (window, worker, lead, coordinator) => {
  expect(memoryTokenBudget(window, "worker")).toBe(worker);
  expect(memoryTokenBudget(window, "lead")).toBe(lead);
  expect(memoryTokenBudget(window, "coordinator")).toBe(coordinator);
});

test("larger roles fit more relevant history without filling casual turns", () => {
  const memory = notebook("Travel 항공편".repeat(12));
  const sizes = (["worker", "lead", "coordinator"] as const).map((role) => {
    const render = (q: string) =>
      String(
        withOwnerMemory(
          q,
          memory,
          q,
          role === "coordinator" ? "Sunny" : undefined,
          undefined,
          undefined,
          [],
          undefined,
          undefined,
          undefined,
          128000,
          role,
        ),
      );
    expect(parse(render("안녕")).entries).toEqual([]);
    const result = render(raw);
    expect(countTokens(result.slice(0, -raw.length))).toBeLessThanOrEqual(
      memoryTokenBudget(128000, role),
    );
    return parse(result).entries.length;
  });
  expect(sizes[0]).toBeGreaterThan(0);
  expect(sizes[1]).toBeGreaterThan(sizes[0]);
  expect(sizes[2]).toBeGreaterThan(sizes[1]);
});

test("restoring a compacted turn can keep a result that would crowd out ordinary recall", () => {
  const result = " test".repeat(610);
  const render = (reason: string) =>
    parse(
      String(
        withOwnerMemory(
          raw,
          notebook("Travel"),
          raw,
          undefined,
          undefined,
          undefined,
          [],
          undefined,
          undefined,
          { reason, requests: ["Travel"], result, pressure: false, saved: undefined },
          64000,
        ),
      ),
    );
  expect(render("continuation").work.result).toBeUndefined();
  for (const reason of ["compaction", "handoff"]) {
    const data = render(reason);
    expect(data.work.result).toBe(result);
    expect(data.entries.length).toBeGreaterThan(0);
  }
});

test("small restoration budgets retain the ends of both a long request and its answer", () => {
  const long = "🌿".repeat(800);
  const work = {
    reason: "compaction",
    requests: ["시작 " + long + " 마지막 조건", "과거 " + long],
    result: "완료 " + long + " 남은 검토",
    pressure: false,
    saved: undefined,
  };
  const output = String(
    withOwnerMemory(
      raw,
      notebook("Travel"),
      raw,
      undefined,
      undefined,
      undefined,
      [],
      undefined,
      undefined,
      work,
      64000,
    ),
  );
  expect(countTokens(output.slice(0, -raw.length))).toBeLessThanOrEqual(memoryTokenBudget(64000));
  const data = parse(output);
  expect(data.work.requests[0]).toMatch(/^시작 .*마지막 조건$/u);
  expect(data.work.result).toMatch(/^완료 .*남은 검토$/u);
  expect(output).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/iu);
  expect(data.entries.length).toBeGreaterThan(0);
});
