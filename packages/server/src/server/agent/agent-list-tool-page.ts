import type { AgentListItemPayload, AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { selectAgentListItems } from "./agent-projections.js";

// A list is for discovery, not an export. Keep room for the MCP wrappers and
// destination ID so large remote inventories can stay inline in provider clients.
export const AGENT_LIST_TOOL_PAGE_BYTES = 6 * 1024;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

type Selection = NonNullable<Parameters<typeof selectAgentListItems>[1]>;
interface AgentListPage {
  agents: AgentListItemPayload[];
  nextOffset?: number;
  detailsOmitted?: true;
}

function byteLength(page: AgentListPage) {
  return Buffer.byteLength(JSON.stringify(page));
}

function compactAgent(agent: AgentListItemPayload): AgentListItemPayload {
  // Retain actual IDs, status, and the exact path. Never return an abbreviated
  // path an agent could accidentally use as the target of a later operation.
  const {
    id,
    shortId,
    title,
    provider,
    status,
    cwd,
    createdAt,
    updatedAt,
    lastUserMessageAt,
    archivedAt,
  } = agent;
  return {
    id,
    shortId,
    title: title?.slice(0, 96) ?? null,
    provider,
    status,
    cwd,
    createdAt,
    updatedAt,
    lastUserMessageAt,
    archivedAt,
    model: null,
    labels: {},
  };
}

export function selectAgentToolPage(
  snapshots: readonly AgentSnapshotPayload[],
  { offset = 0, limit = DEFAULT_LIMIT, ...selection }: Selection & { offset?: number },
): AgentListPage {
  const size = Math.min(limit, MAX_LIMIT);
  // Stable ordering for equal timestamps across repeated reads. This is a
  // live inventory, so unrelated state changes can still move a row.
  const ordered = [...snapshots].sort((a, b) => a.id.localeCompare(b.id));
  const candidates = selectAgentListItems(ordered, {
    ...selection,
    limit: offset + size + 1,
  }).slice(offset);
  const page: AgentListPage = { agents: [] };
  for (const agent of candidates.slice(0, size)) {
    const nextOffset = offset + page.agents.length + 1;
    const fits = (value: AgentListItemPayload) =>
      byteLength({ agents: [...page.agents, value], nextOffset, detailsOmitted: true }) <=
      AGENT_LIST_TOOL_PAGE_BYTES;
    if (fits(agent)) {
      page.agents.push(agent);
    } else if (page.agents.length) {
      break;
    } else {
      const compact = compactAgent(agent);
      if (!fits(compact)) {
        throw Error(
          "One agent record is too large to list inline. Narrow the filters or use its exact ID with get_agent_status.",
        );
      }
      page.agents.push(compact);
      page.detailsOmitted = true;
    }
  }
  if (page.agents.length < candidates.length) page.nextOffset = offset + page.agents.length;
  return page;
}
