import { z } from "zod";

const handoffIds = z.tuple([z.uuid(), z.uuid()]);

/** Parse only an explicit command; never treat free-form chat or worker output as approval. */
export function parseOwnerWorkerHandoff(text: string) {
  const [command, ...args] = text.trim().split(/\s+/u);
  const parsed = handoffIds.safeParse(args);
  if (command?.toLowerCase() !== "/handoff-worker" || !parsed.success) {
    throw Error("Use /handoff-worker <worker ID> <current Lead ID> in the receiving Lead's chat.");
  }
  const [workerId, previousLeadId] = parsed.data;
  return { workerId, previousLeadId };
}
