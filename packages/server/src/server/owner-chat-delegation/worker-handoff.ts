import { z } from "zod";

const handoffIds = z.tuple([z.uuid(), z.uuid()]);
export const isOwnerWorkerHandoffCommand = (text: string) =>
  /^\/(?:handoff-worker|offer-worker-handoff)(?:\s|$)/iu.test(text.trimStart());

/** Parse only an explicit command; never treat free-form chat or worker output as approval. */
export function parseOwnerWorkerHandoff(text: string) {
  const [command, ...args] = text.trim().split(/\s+/u);
  const parsed = handoffIds.safeParse(args);
  if (
    !parsed.success ||
    !command ||
    !["/handoff-worker", "/offer-worker-handoff"].includes(command.toLowerCase())
  ) {
    throw Error("Use /handoff-worker <worker ID> <current Lead ID> in the receiving Lead's chat.");
  }
  const [workerId, previousLeadId] = parsed.data;
  return { workerId, previousLeadId, offer: command.toLowerCase() === "/offer-worker-handoff" };
}
