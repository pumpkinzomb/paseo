import { sessionRole, sessionRights, type SessionRole } from "../session-role.js";
import { defaultAssistantSelection } from "../../default-assistant/index.js";
import { isPersonalMemoryLead } from "../owner-memory.js";
import type { PaseoToolHostDependencies } from "./paseo-tools.js";
type Manager = PaseoToolHostDependencies["agentManager"];
type Storage = PaseoToolHostDependencies["agentStorage"];
// A personal coordinator may have no project workspace. Its active anchor
// is verified independently. Ordinary project roles need a registered room.
function eligible(record: NonNullable<ReturnType<Manager["getAgent"]>>) {
  return (
    !record.owner &&
    !record.background &&
    !("archivedAt" in record && record.archivedAt) &&
    !record.internal &&
    (!!record.workspaceId || record.labels?.["neko.coordinator"] === "true")
  );
}
export async function liveSessionRole(
  agentManager: Manager,
  agentStorage: Storage,
  home: string | undefined,
  id: string,
): Promise<SessionRole | null> {
  const actor = agentManager.getAgent(id);
  if (!actor?.session || !eligible(actor)) return null;
  const role = sessionRole(actor);
  if (role === "worker") return role;
  if (!home || !isPersonalMemoryLead(home, actor)) return role === "coordinator" ? null : role;
  return personalRole(agentManager, agentStorage, home, id, actor, role);
}
async function personalRole(
  agentManager: Manager,
  agentStorage: Storage,
  home: string,
  id: string,
  actor: NonNullable<ReturnType<Manager["getAgent"]>>,
  role: SessionRole,
): Promise<SessionRole | null> {
  // A provider handoff can move the coordinator onto a new segment without copying the label.
  const session = actor.session;
  const anchor = await defaultAssistantSelection(agentManager, home).activeConversationAnchor(id);
  const first = anchor ? (agentManager.getAgent(anchor) ?? (await agentStorage.get(anchor))) : null;
  const stored = await agentStorage.get(id);
  const live = agentManager.getAgent(id);
  if (
    !live ||
    live.session !== session ||
    !eligible(live) ||
    live.workspaceId !== actor.workspaceId ||
    !isPersonalMemoryLead(home, live) ||
    sessionRole(live) !== role ||
    stored?.archivedAt
  )
    return null;
  if (first?.labels["neko.coordinator"] === "true" && isPersonalMemoryLead(home, first))
    return "coordinator";
  return role === "coordinator" ? null : role;
}
export async function isLiveCoordinator(...args: Parameters<typeof liveSessionRole>) {
  const role = await liveSessionRole(...args);
  return role !== null && sessionRights[role].personal;
}
export async function isLiveSessionManager(...args: Parameters<typeof liveSessionRole>) {
  const role = await liveSessionRole(...args);
  return role !== null && sessionRights[role].manage;
}
