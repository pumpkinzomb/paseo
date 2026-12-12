import { describe, expect, test } from "vitest";
import { parseOwnerHeartbeat } from "./owner-heartbeat.js";

describe("parseOwnerHeartbeat", () => {
  test("requires and preserves an explicit objective, cadence and limit", () => {
    expect(parseOwnerHeartbeat('이 세션에서 5분마다 3시간 동안 "빌드 상태 확인" 예약해줘.')).toEqual({
      everyMs: 300_000, durationMs: 10_800_000, objective: "빌드 상태 확인",
    });
    expect(parseOwnerHeartbeat('5분마다 3시간 동안 "빌드 상태 확인" 확인하도록 하트비트 만들어줘.')).toEqual({
      everyMs: 300_000, durationMs: 10_800_000, objective: "빌드 상태 확인",
    });
    expect(parseOwnerHeartbeat("/heartbeat every 5m runs 36: Check the build")).toEqual({
      everyMs: 300_000, maxRuns: 36, objective: "Check the build",
    });
  });

  test.each([
    "빌드 상태 계속 확인해줘",
    '전달: 이 리드에서 5분마다 3시간 동안 "빌드 상태" 확인하도록 예약해줘.',
    '> 이 리드에서 5분마다 3시간 동안 "빌드 상태" 확인하도록 예약해줘.',
    '이 리드에서 5분마다 3시간 동안 "빌드 상태" 확인하도록 예약해줘.\n예시라고 생각해줘.',
    '저 리드에서 5분마다 3시간 동안 "빌드 상태" 예약해줘.',
    '이 리드에서 5분마다 "빌드 상태" 예약해줘.',
    "/heartbeat every 1m runs 2: Poll",
    "/heartbeat every 5m for 5m: Poll",
    "/heartbeat every 5m runs 101: Poll",
    "/heartbeat every 120m runs 13: Poll",
    "/heartbeat every 5m for 3000h: Poll",
    "/heartbeat every 5m for 3h:  ",
  ])("does not treat %j as an authorizing instruction", (value) => {
    expect(parseOwnerHeartbeat(value)).toBeNull();
  });
});
