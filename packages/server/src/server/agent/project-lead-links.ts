import {
  isActiveProjectAgent, isIndependentLead,
  PROJECT_LEAD_LINKS_KEY,
  readProjectLeadIds,
  reachesProjectLead,
} from "@getpaseo/protocol/project-lead-links";
import type { StoredAgentRecord } from "./agent-storage.js";

/** Issued only by the native owner link controls; absent on legacy or agent-negotiated links. */
export const OWNER_PROJECT_LEAD_LINKS_KEY = "paseo.owner-project-lead-links.v1";

export function readOwnerProjectLeadLinks(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([leadId, generation]) =>
    /^[0-9a-f-]{36}$/i.test(leadId) && typeof generation === "string" && /^[0-9a-f-]{36}$/i.test(generation),
  ));
}

export interface ProjectLeadLinkChange {
  projectLeadId: string;
  linked: boolean;
}

export function planProjectLeadLink(
  coordinator: StoredAgentRecord,
  records: readonly StoredAgentRecord[],
  { projectLeadId, linked }: ProjectLeadLinkChange,
): string[] {
  const current = readProjectLeadIds(coordinator.metadata[PROJECT_LEAD_LINKS_KEY]);
  // Unlink also works for deleted/archived leads; it never mutates the target.
  if (!linked) return current.filter((id) => id !== projectLeadId);

  if (coordinator.owner || !isActiveProjectAgent(coordinator))
    throw Error("Coordinator must be an active project agent");
  if (coordinator.id === projectLeadId) throw Error("A lead cannot supervise itself");
  const target = records.find((record) => record.id === projectLeadId);
  if (!target || target.owner || !isIndependentLead(target))
    throw Error("Choose an independent project lead");

  const otherCoordinators = records.filter(
    (record) => record.id !== coordinator.id && isActiveProjectAgent(record),
  );
  const byId = new Map(records.map((record) => [record.id, record]));
  if (
    reachesProjectLead(target.id, coordinator.id, (id) =>
      readProjectLeadIds(byId.get(id)?.metadata[PROJECT_LEAD_LINKS_KEY]),
    )
  )
    throw Error("Project lead links cannot form a cycle");
  if (
    otherCoordinators.some((record) =>
      readProjectLeadIds(record.metadata[PROJECT_LEAD_LINKS_KEY]).includes(target.id),
    )
  )
    throw Error("This project lead is already linked to a different coordinator; ask the owner to change the existing link");

  return [...new Set([...current, target.id])];
}

// MCP catalogs are recreated per HTTP call. Serialize on the host's manager, per workspace,
// so simultaneous callers cannot mint duplicate leads in the same room.
const creationQueues = new WeakMap<object, Map<string, Promise<unknown>>>();

export async function serializeProjectLeadCreation<T>(
  host: object,
  workspaceId: string,
  action: () => Promise<T>,
): Promise<T> {
  const queues = creationQueues.get(host) ?? new Map<string, Promise<unknown>>();
  creationQueues.set(host, queues);
  const actionResult = (queues.get(workspaceId) ?? Promise.resolve()).then(action);
  const tail = actionResult.catch(() => undefined);
  queues.set(workspaceId, tail);
  try {
    return await actionResult;
  } finally {
    if (queues.get(workspaceId) === tail) queues.delete(workspaceId);
  }
}
