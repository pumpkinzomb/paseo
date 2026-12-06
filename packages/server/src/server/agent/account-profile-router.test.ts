import { describe, expect, it } from "vitest";
import {
  type AccountRouteProfile,
  chooseAccountProfile,
  classifyAccountQuota,
} from "./account-profile-router.js";

const exhausted: AccountRouteProfile = {
  id: "personal",
  identity: "p",
  availability: "exhausted",
  resetAt: 42,
};
const ready: AccountRouteProfile = { id: "work", identity: "w", availability: "ready" };
const prior = { id: "personal", identity: "p" };
const pool = { order: ["personal", "work"] };

describe("account profile routing", () => {
  it("honors order and only selects a verified distinct account in the project", () => {
    const profiles: AccountRouteProfile[] = [
      { id: "other", identity: "other", availability: "ready" },
      exhausted,
      ready,
    ];
    expect(chooseAccountProfile({ policy: pool, profiles, boundary: "new" })).toEqual({
      kind: "selected",
      binding: { id: "work", identity: "w" },
    });
    expect(
      chooseAccountProfile({ policy: pool, profiles, explicit: "other", boundary: "new" }),
    ).toEqual({ kind: "pause", reason: "profile-unavailable" });
  });
  it("can turn off rollover and never routes an in-flight request", () => {
    const profiles = [exhausted, ready];
    expect(
      chooseAccountProfile({ policy: pool, profiles, previous: prior, boundary: "in-flight" }),
    ).toEqual({ kind: "pause", reason: "request-in-flight" });
    expect(
      chooseAccountProfile({
        policy: { ...pool, enabled: false },
        profiles,
        previous: prior,
        boundary: "next-request",
      }),
    ).toEqual({ kind: "pause", reason: "limited", resetAt: 42 });
  });
  it("switches only at the next request on a positive exhaustion result", () => {
    expect(
      chooseAccountProfile({
        policy: pool,
        profiles: [exhausted, ready],
        previous: prior,
        boundary: "next-request",
      }),
    ).toEqual({ kind: "selected", binding: { id: "work", identity: "w" } });
    expect(
      chooseAccountProfile({
        policy: pool,
        profiles: [{ ...exhausted, availability: "unknown" }, ready],
        previous: prior,
        boundary: "next-request",
      }),
    ).toEqual({ kind: "pause", reason: "profile-unavailable" });
    expect(
      chooseAccountProfile({
        policy: pool,
        profiles: [{ ...exhausted, identity: "replaced" }, ready],
        previous: prior,
        boundary: "next-request",
      }),
    ).toEqual({ kind: "pause", reason: "identity-changed" });
  });
  it("does not enable automatic switching by registering aliases for one login", () => {
    expect(
      chooseAccountProfile({
        policy: pool,
        profiles: [exhausted, { ...ready, identity: "p" }],
        boundary: "new",
      }),
    ).toEqual({ kind: "manual-selection" });
  });
});

describe("account quota evidence", () => {
  const now = 1_000_000;
  const resetsAt = new Date(now + 1000).toISOString();
  const windows = [{ id: "weekly", label: "Weekly", summary: true, usedPct: 100, resetsAt }];
  const report = { status: "available" as const, windows };
  it("rejects missing, past, stale, and model-only quota as evidence of account exhaustion", () => {
    expect(classifyAccountQuota(report, now - 31_000, now)).toEqual({ availability: "unknown" });
    for (const window of [
      { ...windows[0]!, resetsAt: null },
      { ...windows[0]!, resetsAt: new Date(now - 1).toISOString() },
      { ...windows[0]!, summary: false },
    ]) {
      expect(classifyAccountQuota({ ...report, windows: [window] }, now, now)).toEqual({
        availability: "unknown",
      });
    }
  });
  it("does not route from an unqueried manual usage source", () => {
    expect(classifyAccountQuota({ status: "not_fetched" }, now, now)).toEqual({
      availability: "unknown",
    });
  });
  it("retains account if the provider reports remaining credits, and does not round up", () => {
    expect(
      classifyAccountQuota(
        {
          ...report,
          balances: [{ id: "credits", label: "Credits", unit: "credits", remaining: 2 }],
        },
        now,
        now,
      ),
    ).toEqual({ availability: "unknown" });
    expect(
      classifyAccountQuota(
        {
          ...report,
          windows: [{ ...windows[0]!, usedPct: 99.99 }],
        },
        now,
        now,
      ),
    ).toEqual({ availability: "ready" });
  });
});
