import {
  isIndependentLead,
  PROJECT_LEAD_LINKS_KEY,
  readProjectLeadIds,
} from "@getpaseo/protocol/project-lead-links";
import type { StoredAgentRecord } from "./agent-storage.js";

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

  if (!isIndependentLead(coordinator)) throw Error("Coordinator must be an independent lead");
  if (coordinator.id === projectLeadId) throw Error("A lead cannot supervise itself");
  const target = records.find((record) => record.id === projectLeadId);
  if (!target || !isIndependentLead(target)) throw Error("Choose an independent project lead");

  const otherCoordinators = records.filter(
    (record) => record.id !== coordinator.id && isIndependentLead(record),
  );
  if (
    otherCoordinators.some((record) =>
      readProjectLeadIds(record.metadata[PROJECT_LEAD_LINKS_KEY]).includes(coordinator.id),
    )
  )
    throw Error("A supervised project lead cannot be a coordinator");
  if (readProjectLeadIds(target.metadata[PROJECT_LEAD_LINKS_KEY]).length > 0)
    throw Error("A coordinator cannot be linked as a project lead");
  if (
    otherCoordinators.some((record) =>
      readProjectLeadIds(record.metadata[PROJECT_LEAD_LINKS_KEY]).includes(target.id),
    )
  )
    throw Error("This project lead is already linked to a different coordinator");

  return [...new Set([...current, target.id])];
}
