import { z } from "zod";
import {
  unavailable,
  type UsageReport,
  type UsageScope,
  type UsageAccount,
} from "@getpaseo/plugin/server/usage";
import { activeRouterKey, installedOpenCode } from "./opencode.js";

export const routerInput = z.strictObject({});
export async function discoverRouter(
  scope: UsageScope,
  install = installedOpenCode(),
): Promise<UsageAccount[]> {
  if (
    scope.kind === "session" &&
    (scope.provider !== "opencode" ||
      !scope.model?.startsWith("openrouter/") ||
      scope.env.OPENCODE_DB ||
      scope.env.XDG_DATA_HOME)
  )
    return [];
  if (!(await activeRouterKey(install).catch(() => null))) return [];
  return [{ key: "default", label: "OpenCode", input: {} }];
}
const spend = z.object({
  data: z.object({ usage_daily: z.number(), usage_weekly: z.number(), usage_monthly: z.number() }),
});
export async function fetchRouterUsage(
  input: unknown,
  fetchApi: typeof fetch = fetch,
  install = installedOpenCode(),
): Promise<UsageReport> {
  routerInput.parse(input);
  const key = await activeRouterKey(install);
  if (!key) return unavailable({ kind: "rejected", status: 401, refreshedBy: "opencode" });
  const result = await fetchApi("https://openrouter.ai/api/v1/key", {
    headers: { Authorization: "Bearer " + key, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (result.status === 401 || result.status === 403)
    return unavailable({ kind: "rejected", status: result.status, refreshedBy: "opencode" });
  if (!result.ok) throw new Error("OpenRouter usage HTTP " + result.status);
  const parsed = spend.safeParse(await result.json());
  if (!parsed.success) throw new Error("OpenRouter usage is unavailable");
  const { usage_daily, usage_weekly, usage_monthly } = parsed.data.data;
  return {
    status: "available",
    windows: [],
    balances: [
      {
        id: "spend_daily",
        label: "Spent today (UTC)",
        shortLabel: "today",
        used: usage_daily,
        unit: "usd",
      },
      {
        id: "spend_weekly",
        label: "Spent this week (UTC)",
        shortLabel: "wk",
        used: usage_weekly,
        unit: "usd",
      },
      {
        id: "spend_monthly",
        label: "Spent this month (UTC)",
        shortLabel: "mo",
        used: usage_monthly,
        unit: "usd",
      },
    ],
  };
}
