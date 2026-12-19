import { execFile } from "node:child_process";
import { promisify } from "node:util";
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
  const args = calendarArgs(selection);
  const helper = path.resolve(path.dirname(process.execPath), "../Helpers/paseo-calendar-brief");
  try {
    const { stdout } = await promisify(execFile)(helper, args, {
      encoding: "utf8",
      timeout: args[0] === "choose" ? 120000 : 15000,
      maxBuffer: 2_000_000,
    });
    return JSON.parse(stdout);
  } catch {
    throw Error("Calendar unavailable");
  }
}
