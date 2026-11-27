import type { AgentManager } from "./agent/agent-manager.js";
import type { StoredAgentRecord } from "./agent/agent-storage.js";

interface Ports {
  serverId: string;
  manager: Pick<
    AgentManager,
    | "listAgents"
    | "getAgent"
    | "cancelAgentRunForInstalledUpdate"
    | "hasSyntheticLeadPlanForInstalledUpdate"
    | "hasBackgroundDrainForInstalledUpdate"
    | "drainAgentBackgroundForInstalledUpdate"
  >;
  getStored(id: string): Promise<StoredAgentRecord | null | undefined>;
  checkpointLeads(ids: readonly string[]): Promise<void>;
}

async function owningLead(id: string, ports: Ports): Promise<string | null> {
  const seen = new Set<string>();
  while (!seen.has(id) && seen.size < 64) {
    seen.add(id);
    const record = await ports.getStored(id);
    if (!record || record.archivedAt || record.internal || record.owner) return null;
    const parent = record.labels["paseo.parent-agent-id"];
    if (!parent)
      return record.labels["paseo.role"] === "assistant" && record.persistence?.sessionId
        ? id
        : null;
    if (record.labels["paseo.parent-server-id"] !== ports.serverId) return null;
    id = parent;
  }
  return null;
}

async function pausePlan(ports: Ports) {
  const live = ports.manager.listAgents();
  if (live.length > 256) throw new Error("Installed update agent inventory exceeds the bound");
  const plan = [];
  for (const agent of live) {
    if (agent.internal || agent.owner) continue;
    const idleLocalProposal =
      agent.lifecycle === "idle" && ports.manager.hasSyntheticLeadPlanForInstalledUpdate(agent.id);
    if (agent.lifecycle !== "running" && !idleLocalProposal) continue;
    if (!agent.persistence?.sessionId) continue;
    const leadId = await owningLead(agent.id, ports);
    if (leadId && (!idleLocalProposal || agent.id !== leadId))
      plan.push({ agent, leadId, idleLocalProposal });
  }
  return plan;
}

async function cancelPlannedRun(
  ports: Ports,
  item: Awaited<ReturnType<typeof pausePlan>>[number],
  assertCurrent: () => void,
) {
  const { agent, leadId } = item;
  assertCurrent();
  const owner = await owningLead(agent.id, ports);
  assertCurrent();
  const current = ports.manager.getAgent(agent.id);
  if (
    !current ||
    current.persistence?.sessionId !== agent.persistence?.sessionId ||
    current.activeTurnId !== agent.activeTurnId ||
    current.updatedAt !== agent.updatedAt ||
    current.lifecycle !== agent.lifecycle ||
    (item.idleLocalProposal && !ports.manager.hasSyntheticLeadPlanForInstalledUpdate(agent.id)) ||
    owner !== leadId
  )
    throw new Error("Installed update agent ownership or active run changed");
  const result = await ports.manager.cancelAgentRunForInstalledUpdate(agent.id, assertCurrent, {
    allowSyntheticLeadPlan: leadId !== agent.id,
  });
  assertCurrent();
  if (result.status !== "settled" && result.status !== "not_running")
    throw new Error("Installed update run interruption was not acknowledged");
  const after = ports.manager.getAgent(agent.id);
  if (after?.lifecycle === "running" || after?.pendingPermissions.size)
    throw new Error("Installed update agent still has active work or approval");
}

async function drainIdleLeadBackground(ports: Ports, assertCurrent: () => void) {
  const live = ports.manager.listAgents();
  if (live.length > 256) throw new Error("Installed update agent inventory exceeds the bound");
  for (const agent of live) {
    if (
      agent.internal ||
      agent.owner ||
      agent.lifecycle !== "idle" ||
      !agent.persistence?.sessionId ||
      !ports.manager.hasBackgroundDrainForInstalledUpdate(agent.id)
    )
      continue;
    assertCurrent();
    const leadId = await owningLead(agent.id, ports);
    assertCurrent();
    if (!leadId) continue;
    const current = ports.manager.getAgent(agent.id);
    if (
      !current ||
      current.lifecycle !== "idle" ||
      current.persistence?.sessionId !== agent.persistence.sessionId
    )
      throw Error("Installed update background ownership changed");
    await ports.manager.drainAgentBackgroundForInstalledUpdate(agent.id, assertCurrent);
    assertCurrent();
    if ((await owningLead(agent.id, ports)) !== leadId)
      throw Error("Installed update background ownership changed");
  }
}

/** Called only after exact installed approval verification, with new ingress fenced.
 * Normal run cancellation retains native/session history; it never approves tools,
 * deletes records, signals processes or treats unknown ownership as permission.
 */
export async function prepareLeadOwnedRunsForInstalledUpdate(
  ports: Ports,
  assertCurrent: () => void,
) {
  assertCurrent();
  const plan = await pausePlan(ports);
  assertCurrent();
  const leaders = [
    ...new Set(plan.filter((item) => !item.idleLocalProposal).map((item) => item.leadId)),
  ];
  if (leaders.length) await ports.checkpointLeads(leaders);
  assertCurrent();
  plan.sort((a, b) => Number(a.agent.id === a.leadId) - Number(b.agent.id === b.leadId));
  const stopped: string[] = [];
  for (const item of plan) {
    await cancelPlannedRun(ports, item, assertCurrent);
    stopped.push(item.agent.id);
    // Cancellation persists idle snapshots: re-checkpoint the lead after every stop.
    if (leaders.length) await ports.checkpointLeads(leaders);
    assertCurrent();
  }
  await drainIdleLeadBackground(ports, assertCurrent);
  return { leaders, stopped };
}
