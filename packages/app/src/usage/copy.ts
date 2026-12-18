import type { TFunction } from "i18next";
import type { UsageProblem } from "@getpaseo/protocol/messages";
import { i18n } from "@/i18n/i18next";
import { formatAgo } from "./format";

// Messages for usage failures outside the UI. Rendered copy uses useTranslation.
export const usageCopy = {
  problem: (problem: UsageProblem, now: Date = new Date(), t: TFunction = i18n.t): string => {
    if (problem.kind === "no_quota") {
      if (problem.detail === "OpenCode Go usage is unavailable for this workspace")
        return t("providerUsage.goStatusUnavailable");
      if (problem.detail === "No active OpenCode Go subscription")
        return t("providerUsage.goSubscriptionMissing");
      return problem.detail;
    }
    if (problem.kind === "expired" && problem.refreshedBy === "claude")
      return t("providerUsage.claudeUsageExpired");
    const remedy = problem.refreshedBy
      ? t("providerUsage.runToRefresh", { command: problem.refreshedBy })
      : t("providerUsage.signInAgain");
    if (problem.kind === "rejected")
      return t("providerUsage.loginRejected", { status: problem.status, remedy });
    return t("providerUsage.loginExpired", {
      relativeTime: formatAgo(problem.expiresAt, now.getTime(), t),
      remedy,
    });
  },
  get clientUnavailable() {
    return i18n.t("providerUsage.clientUnavailable");
  },
} as const;
