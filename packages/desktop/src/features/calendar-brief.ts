import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
const key = z.string().regex(/^[a-f0-9]{64}$/);
const details = {
  title: z
    .string()
    .trim()
    .min(1)
    .max(180)
    .regex(/^[^\p{Cc}]+$/u),
  start: z.number().int().positive().max(8640000000000000),
  end: z.number().int().positive().max(8640000000000000),
};
export const calendarEdit = z
  .discriminatedUnion("action", [
    z.object({ action: z.literal("create"), calendar: key, ...details }).strict(),
    z.object({ action: z.literal("update"), calendar: key, version: key, ...details }).strict(),
    z.object({ action: z.literal("delete"), calendar: key, version: key }).strict(),
  ])
  .refine((x) => x.action === "delete" || x.start < x.end);
export type CalendarEdit = z.infer<typeof calendarEdit>;
import path from "node:path";

export function calendarArgs(selection: unknown): string[] {
  if (selection === "choose") return ["choose"];
  if (
    !Array.isArray(selection) ||
    !selection.length ||
    selection.length > 128 ||
    !selection.every((id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))
  )
    throw Error("Invalid calendar selection");
  return ["events", ...new Set<string>(selection)];
}
export async function calendarBrief(selection: unknown): Promise<unknown> {
  const mutation = calendarEdit.safeParse(selection);
  const args = mutation.success ? ["edit"] : calendarArgs(selection);
  const helper = path.resolve(path.dirname(process.execPath), "../Helpers/paseo-calendar-brief");
  try {
    const task = promisify(execFile)(helper, args, {
      encoding: "utf8",
      timeout: args[0] === "choose" ? 120000 : 15000,
      maxBuffer: 2_000_000,
    });
    if (mutation.success) task.child.stdin?.end(JSON.stringify(mutation.data));
    const { stdout } = await task;
    return JSON.parse(stdout);
  } catch {
    throw Error("Calendar unavailable");
  }
}
