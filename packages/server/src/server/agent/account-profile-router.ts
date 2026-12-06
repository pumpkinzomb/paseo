import { z } from "zod";
import { AccountProfileSchema, AccountFingerprintSchema } from "./account-profile.js";
import type { UsageReportEntry } from "@getpaseo/protocol/messages";

/**
 * Choose a verified profile for one request boundary. The caller owns the
 * project's allowlist and must verify provider identity before dispatch.
 * This module never starts a provider, changes login, or replays a turn.
 */
export interface AccountRouteProfile {
  id: string;
  identity: string;
  availability: "ready" | "exhausted" | "unavailable" | "unknown";
  resetAt?: number;
}

export interface AccountRoutePolicy {
  /** Owner-set priority and project billing/data scope. */
  order: readonly string[];
  /** Omitted means enabled when the project has at least two verified profiles. */
  enabled?: boolean;
}

export const AccountPoolBindingSchema = z.object({
  id: AccountProfileSchema,
  identity: AccountFingerprintSchema,
}).strict();
export type AccountPoolBinding = z.infer<typeof AccountPoolBindingSchema>;

export type AccountRouteDecision =
  | { kind: "selected"; binding: AccountPoolBinding }
  | { kind: "manual-selection" }
  | {
      kind: "pause";
      reason: "request-in-flight" | "profile-unavailable" | "identity-changed" | "limited";
      resetAt?: number;
    };

export function chooseAccountProfile(input: {
  policy: AccountRoutePolicy;
  profiles: readonly AccountRouteProfile[];
  explicit?: string;
  previous?: AccountPoolBinding;
  boundary: "new" | "next-request" | "in-flight";
}): AccountRouteDecision {
  if (input.boundary === "in-flight") return { kind: "pause", reason: "request-in-flight" };

  const order = [...new Set(input.policy.order)];
  const find = (id: string) => {
    const matches = input.profiles.filter((profile) => profile.id === id && profile.identity);
    return order.includes(id) && matches.length === 1 ? matches[0] : undefined;
  };
  const candidates = order.map(find).filter((profile) => profile !== undefined);
  const automatic =
    input.policy.enabled ?? new Set(candidates.map((profile) => profile.identity)).size >= 2;
  const selected = ({ id, identity }: AccountRouteProfile): AccountRouteDecision => ({
    kind: "selected",
    binding: { id, identity },
  });
  const unavailable = (): AccountRouteDecision => ({
    kind: "pause",
    reason: "profile-unavailable",
  });
  const limited = (profile: AccountRouteProfile): AccountRouteDecision => ({
    kind: "pause",
    reason: "limited",
    ...(profile.resetAt === undefined ? {} : { resetAt: profile.resetAt }),
  });
  const bindOnly = (profile?: AccountRouteProfile) =>
    profile?.availability === "ready"
      ? selected(profile)
      : profile?.availability === "exhausted"
        ? limited(profile)
        : unavailable();

  if (input.explicit !== undefined) return bindOnly(find(input.explicit));
  if (input.previous) {
    const current = find(input.previous.id);
    if (!current) return unavailable();
    if (current.identity !== input.previous.identity)
      return { kind: "pause", reason: "identity-changed" };
    if (current.availability !== "exhausted" || !automatic) return bindOnly(current);

    // Exhaustion is a positive provider signal. An unknown or failed probe is
    // not proof of exhaustion and never moves a session to somebody else.
    const alternate = candidates.find(
      (profile) => profile.identity !== current.identity && profile.availability === "ready",
    );
    return alternate ? selected(alternate) : limited(current);
  }
  if (!automatic) return { kind: "manual-selection" };
  const initial = find(order[0] ?? "");
  if (!initial) return unavailable();
  if (initial.availability !== "exhausted") return bindOnly(initial);
  const alternate = candidates.find(
    (profile) => profile.identity !== initial.identity && profile.availability === "ready",
  );
  return alternate ? selected(alternate) : limited(initial);
}

/** Consume a fresh account-scoped report, not lastSuccessful or display estimates.
 * Scope-specific windows cannot prove that the entire account is exhausted. */
export function classifyAccountQuota(
  report: UsageReportEntry["report"],
  observedAt: number,
  now: number,
): Pick<AccountRouteProfile, "availability" | "resetAt"> {
  if (!Number.isFinite(observedAt) || observedAt > now || now - observedAt > 30_000)
    return { availability: "unknown" };
  if (report.status !== "available") {
    return {
      availability:
        report.status === "unavailable" && report.problem.kind !== "no_quota"
          ? "unavailable"
          : "unknown",
    };
  }
  const windows = report.windows.filter((window) => window.summary === true);
  // Do not move away from accessible provider credits based on a subscription
  // bar alone. Also don't assume a balance with an unknown value is exhausted.
  if (report.balances?.some((balance) => balance.remaining == null || balance.remaining > 0))
    return { availability: "unknown" };

  const measured = windows.map((window) => {
    const resetAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    const usedPct = window.usedPct;
    return { usedPct, resetAt };
  });
  const full = measured.filter(
    ({ usedPct, resetAt }) =>
      usedPct != null && Number.isFinite(usedPct) && usedPct >= 100 && resetAt > now,
  );
  if (full.length > 0)
    return {
      availability: "exhausted",
      resetAt: Math.max(...full.map((window) => window.resetAt)),
    };
  if (
    measured.length > 0 &&
    measured.every(
      ({ usedPct, resetAt }) =>
        usedPct != null &&
        Number.isFinite(usedPct) &&
        usedPct >= 0 &&
        usedPct < 100 &&
        resetAt > now,
    )
  )
    return { availability: "ready" };
  return { availability: "unknown" };
}
