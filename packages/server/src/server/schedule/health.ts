import type { StoredSchedule, ScheduleSummary } from "@getpaseo/protocol/schedule/types";

type Health = NonNullable<ScheduleSummary["health"]>;

// Read only a bounded tail. Manual runs do not count towards scheduler failures.
export function scheduleHealth(
  schedule: Pick<StoredSchedule, "status" | "pauseReason" | "runs" | "nextRunAt">,
  now: number,
): Health {
  if (schedule.status === "paused") return schedule.pauseReason ?? "ok";
  if (schedule.status !== "active") return "ok";
  const recent = (schedule.runs ?? []).slice(-12).toReversed();
  const automatic = recent.filter((run) => !run.manual);
  const last = automatic[0];
  const running = recent.find((run) => run.status === "running");
  const next = Date.parse(schedule.nextRunAt ?? "");
  if (last && next <= Date.parse(last.scheduledFor)) return "repeated_slot";
  if (!Number.isFinite(next) && !(running && schedule.nextRunAt === null)) return "invalid_cursor";
  if (automatic.length >= 3 && automatic.slice(0, 3).every((run) => run.status === "failed"))
    return "failures";
  if (next < now - 120_000) return running ? "overrun" : "overdue";
  return "ok";
}
