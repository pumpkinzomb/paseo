import { isActiveProjectAgent, isIndependentLead } from "@getpaseo/protocol/project-lead-links";
import { defaultAssistantSelection } from "../../default-assistant/index.js";
import { isPersonalMemoryLead } from "../owner-memory.js";
import type { PaseoToolHostDependencies } from "./paseo-tools.js";
type Manager = PaseoToolHostDependencies["agentManager"];
type Storage = PaseoToolHostDependencies["agentStorage"];
export async function isLiveCoordinator(
  agentManager: Manager,
  agentStorage: Storage,
  home: string,
  id: string,
) {
  const current = agentManager.getAgent(id);
  const session = current?.session;
  if (!session || !isPersonalMemoryLead(home, current)) return false;
  const anchor = await defaultAssistantSelection(agentManager, home).activeConversationAnchor(id);
  if (!anchor) return false;
  const first = agentManager.getAgent(anchor) ?? (await agentStorage.get(anchor));
  if ((await agentStorage.get(id))?.archivedAt) return false;
  const live = agentManager.getAgent(id);
  return (
    !!live &&
    live.lifecycle !== "closed" &&
    !live.internal &&
    !live.background &&
    live.metadata?.["paseo.coordination-role"] !== "worker" &&
    isPersonalMemoryLead(home, live) &&
    first?.labels["neko.coordinator"] === "true" &&
    isPersonalMemoryLead(home, first) &&
    live.session === session
  );
}
export async function isLiveSessionManager(
  agentManager: Manager,
  agentStorage: Storage,
  home: string | undefined,
  callerAgentId: string,
) {
  const actor = agentManager.getAgent(callerAgentId);
  if (!actor?.session || actor.internal || actor.background || actor.owner) return false;
  if (actor.labels?.["neko.coordinator"] === "true")
    return Boolean(
      home && (await isLiveCoordinator(agentManager, agentStorage, home, callerAgentId)),
    );
  const role = actor.metadata?.["paseo.coordination-role"];
  return Boolean(
    isActiveProjectAgent(actor) &&
    (role === "lead" || (role !== "worker" && isIndependentLead(actor))),
  );
}
