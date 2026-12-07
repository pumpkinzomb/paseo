import { isDeepStrictEqual as equal } from "node:util";
import path from "node:path";
import { maintenanceRecord } from "./installed-maintenance.js";

export async function readReviewedStrandedFile(control: string, allowResumed: boolean) {
  const resumed = path.join(control, "approved-resumed-review.json");
  try {
    const snapshot = await maintenanceRecord(resumed);
    if (!allowResumed) throw Error("Unrecognized resumed stranded scope");
    return { file: resumed, snapshot };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const file = path.join(control, "approved-plan.json");
  return { file, snapshot: await maintenanceRecord(file) };
}

export async function assertReviewedStrandedFile(
  file: string,
  snapshot: Awaited<ReturnType<typeof maintenanceRecord>>,
) {
  if (!equal(await maintenanceRecord(file), snapshot))
    throw Error("Stranded recovery review disappeared");
}
