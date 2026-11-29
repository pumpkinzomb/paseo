import { expect, it } from "vitest";
import { parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import { PROJECT_LEAD_LINKS_KEY } from "@getpaseo/protocol/project-lead-links";
import type { StreamItem } from "@/types/stream";
import { collectInternalReportSenderKeys } from "./internal-report-senders";
import { isVisibleTaskChatItem } from "./presentation";

it("uses the same incoming-report visibility for project leads and worker agents", () => {
  const coordinator = { serverId: "local", agentId: "coordinator" };
  const company = { serverId: "local", agentId: "company" };
  const worker = { id: "worker", labels: parentAddressLabels(coordinator) };
  const companyWorker = { id: "company-worker", labels: parentAddressLabels(company) };
  const projectLead = { id: company.agentId, labels: {} };
  const manager = {
    id: coordinator.agentId,
    labels: {},
    metadata: { [PROJECT_LEAD_LINKS_KEY]: [company.agentId] },
  };
  const agents = new Map<
    string,
    { id: string; labels: Record<string, string>; metadata?: Record<string, unknown> }
  >([manager, worker, companyWorker, projectLead].map((agent) => [agent.id, agent]));
  const directories = (): [string, { agents: typeof agents; agentDetails: typeof agents }][] => [
    ["local", { agents, agentDetails: new Map() }],
  ];
  const report = (
    id: string,
    event: "message" | "finished" = "message",
    serverId = "local",
  ): StreamItem => ({
    id,
    kind: "tool_call",
    timestamp: new Date(),
    payload: {
      source: "agent",
      data: {
        callId: id,
        provider: "codex",
        name: "agent_message",
        status: "completed",
        error: null,
        detail: { type: "plain_text", text: "Report", icon: "bot" },
        agentMessage: { event, sender: { id, serverId }, text: "Report" },
      },
    },
  });
  const keys = new Set(collectInternalReportSenderKeys(directories(), coordinator));
  const visible = (row: StreamItem) => isVisibleTaskChatItem(row, coordinator.serverId, keys);
  expect(visible(report("worker"))).toBe(false);
  expect(visible(report("company"))).toBe(false);
  expect(visible(report("company", "finished"))).toBe(true);
  expect(visible(report("company", "message", "remote"))).toBe(true);
  expect(visible(report("company-worker"))).toBe(true);
  const companyKeys = new Set(collectInternalReportSenderKeys(directories(), company));
  expect(isVisibleTaskChatItem(report("coordinator"), "local", companyKeys)).toBe(true);
  expect(isVisibleTaskChatItem(report("company-worker"), "local", companyKeys)).toBe(false);
  agents.set(manager.id, { ...manager, metadata: { [PROJECT_LEAD_LINKS_KEY]: [] } });
  expect(
    isVisibleTaskChatItem(
      report("company"),
      "local",
      new Set(collectInternalReportSenderKeys(directories(), coordinator)),
    ),
  ).toBe(true);
});
