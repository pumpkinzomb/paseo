import { isLegacyMemoryTopic } from "@getpaseo/protocol/memory-quality";
import { managementRecord } from "./session-role.js";
import type { MemoryLookup, MemoryResults, OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import { isPersonalMemoryLead, type OwnerMemory } from "./owner-memory.js";
import type { AgentStorage } from "./agent-storage.js";
import type { DefaultAssistantSelection } from "../default-assistant/index.js";
import { containsCredential, credentialLabel } from "./memory-facts.js";
import { rankMemory } from "./memory-recall.js";

type Note = OwnerMemorySnapshot["entries"][number];
export type Hit = MemoryResults["hits"][number];
interface Candidate {
  anchor: string;
  lead: string;
  entry: Note;
  store: OwnerMemory;
  revision: number;
}
export function recallTerms(text: string) {
  if (
    containsCredential(text) ||
    credentialLabel(text) ||
    /https?:|@|[<>`]|[\w-]{25,}/iu.test(text)
  )
    return "";
  const words =
    text
      .normalize("NFKC")
      .toLowerCase()
      .slice(0, 512)
      .match(/[\p{L}][\p{L}\p{N}]{1,23}/gu) ?? [];
  return [
    ...new Set(
      words.filter(
        (w) =>
          !/^(?:응응|그래|오케이|좋아|고마워|안녕|알겠어|진행|해줘|확인|체크|확인해줘|뭐야|어떻게|다시|지금|이거|그거|거기|오늘|기억|기억나|내가|알려줘|우리|관련|질문|please|thanks|hello|what|when|that|the|and|was|remember|how|this|you|for|can|yes|okay|ok|tell|me|my|do)$/iu.test(
            w,
          ),
      ),
    ),
  ]
    .slice(0, 10)
    .join(" ")
    .slice(0, 200);
}
export interface LocalSearch {
  home: string;
  memory: OwnerMemory;
  storage: Pick<AgentStorage, "listActive" | "get">;
  selection: Pick<DefaultAssistantSelection, "memoryAnchors">;
  current: () => boolean;
}
function describe(c: Candidate) {
  return { title: c.entry.key, text: c.entry.text, updated: Date.parse(c.entry.updatedAt) };
}
function eligible(
  agent: Awaited<ReturnType<AgentStorage["get"]>>,
): agent is NonNullable<typeof agent> {
  return (
    !!agent &&
    !agent.owner &&
    !agent.internal &&
    !agent.background &&
    !agent.archivedAt &&
    managementRecord(agent)
  );
}
async function recoverNotebook(
  store: OwnerMemory,
  ids: string[],
  ctx: LocalSearch & { reconcileMap?: boolean },
) {
  await store.recoverHistory(ids, ctx.current);
  if (ctx.reconcileMap && ctx.current()) await store.reconcileMap(ctx.current);
}
// Startup and accepted plain turns use the same active logical room. No
// remote session gains access to the owner's memory management endpoints.
export async function recoverLeadHistory(
  ctx: LocalSearch & {
    selection: Pick<DefaultAssistantSelection, "memoryAnchors" | "inspectConversationAgentIds">;
    reconcileMap?: boolean;
    coordinatorEnabled?: (anchor: string) => Promise<boolean>;
  },
  only?: string,
) {
  if (!ctx.current() || !(await ctx.memory.read()).enabled) return;
  const agents = only ? [await ctx.storage.get(only)] : await ctx.storage.listActive();
  const anchors = await ctx.selection.memoryAnchors();
  const visited = new Set<string>();
  const failures: unknown[] = [];
  for (const agent of agents) {
    if (!eligible(agent)) continue;
    try {
      const anchor = anchors.has(agent.id) ? anchors.get(agent.id) : agent.id;
      if (!anchor || visited.has(anchor) || !ctx.current()) continue;
      const root = anchor === agent.id ? agent : await ctx.storage.get(anchor);
      if (!root) continue;
      const personal = root.labels["neko.coordinator"] === "true";
      if (
        personal
          ? !(await ctx.coordinatorEnabled?.(anchor))
          : agent.labels["neko.coordinator"] === "true"
      )
        continue;
      const ids = await ctx.selection.inspectConversationAgentIds(agent.id);
      if (ids[0] !== anchor || !ids.includes(agent.id)) continue;
      const store = personal ? ctx.memory : ctx.memory.forConversation(anchor);
      visited.add(anchor);
      await recoverNotebook(store, ids, ctx);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, "Lead memory recovery incomplete");
}
async function collect(ctx: LocalSearch, withOwner: boolean) {
  const { memory, selection, storage } = ctx;
  const [records, anchors] = await Promise.all([storage.listActive(), selection.memoryAnchors()]);
  const scopes = memory.indexedConversations();
  const rooms = new Map<string, { lead: string; id: string }>();
  for (const agent of records) {
    if (!eligible(agent)) continue;
    const anchor = anchors.has(agent.id) ? anchors.get(agent.id) : agent.id;
    if (!anchor || !scopes(anchor)) continue;
    rooms.set(anchor, { id: agent.id, lead: (agent.title?.trim() || agent.id).slice(0, 120) });
  }
  if (withOwner) rooms.set("", { lead: "Coordinator", id: "" });
  const items: Candidate[] = [];
  const keys = [...rooms.keys()];
  for (let i = 0; i < keys.length && ctx.current(); i += 8) {
    await Promise.all(
      keys.slice(i, i + 8).map(async (anchor) => {
        const { lead } = rooms.get(anchor)!;
        const store = anchor ? memory.forConversation(anchor) : memory;
        const data = await store.read().catch(() => null);
        if (!data?.enabled || containsCredential(lead)) return;
        for (const entry of data.entries) {
          if (
            isLegacyMemoryTopic(entry) ||
            containsCredential(entry.key) ||
            containsCredential(entry.text)
          )
            continue;
          items.push({ anchor, lead, entry, store, revision: data.revision });
        }
      }),
    );
  }
  return { items, rooms };
}
// Keep proactive evidence local and scoped like normal linked recall. Do not copy
// a lead's notes into the owner's store or treat them as global preferences.
export async function reviewReferences(ctx: LocalSearch): Promise<Hit[]> {
  if (!ctx.current() || !(await ctx.memory.read()).enabled) return [];
  const { items } = await collect(ctx, false);
  if (!ctx.current() || !(await ctx.memory.read()).enabled) return [];
  return items.map(({ lead, entry, store }) => ({
    host: "",
    lead,
    key: entry.key,
    text: entry.text,
    updatedAt: entry.updatedAt,
    score: Date.parse(entry.updatedAt),
    aging: store.isAging(entry),
  }));
}

async function ranked(memory: OwnerMemory, items: Candidate[], search: MemoryLookup) {
  const query = search.query;
  // Subject notes are weak evidence. Require a direct topic match, never
  // a match on the generic template, lead name or embedding alone.
  if (search.automatic)
    items = items.filter(
      (c) =>
        !c.entry.key.startsWith("Topic · ") ||
        rankMemory(query, [c], (x) => ({
          text: x.entry.key.slice("Topic · ".length),
          updated: Date.parse(x.entry.updatedAt),
        }))[0]?.relevant,
    );
  items.sort(
    (a, b) =>
      b.entry.updatedAt.localeCompare(a.entry.updatedAt) ||
      a.anchor.localeCompare(b.anchor) ||
      a.entry.key.localeCompare(b.entry.key),
  );
  if (!query) return items.map((item) => ({ item, score: Date.parse(item.entry.updatedAt) }));
  const first = [];
  for (let i = 0; i < items.length; i += 64) {
    first.push(
      ...rankMemory(query, items.slice(i, i + 64), (c) => ({
        ...describe(c),
        title: c.lead + " " + c.entry.key,
      })).filter((r) => r.relevant),
    );
  }
  const front = first.sort((a, b) => b.score - a.score).map((m) => m.item);
  const shortlist = [...new Set([...front, ...items])].slice(0, 24);
  const similarities = await memory.rankAcross(query, shortlist);
  const head = rankMemory(
    query,
    shortlist,
    (c) => ({ ...describe(c), title: c.lead + " " + c.entry.key }),
    similarities,
  ).filter((r) => r.relevant);
  const included = new Set(shortlist);
  return [...head, ...first.filter((r) => !included.has(r.item))];
}
export async function searchLocal(
  ctx: LocalSearch,
  search: MemoryLookup,
  withOwner: boolean,
): Promise<MemoryResults> {
  const empty: MemoryResults = { hits: [], unavailable: [], more: false };
  if (!ctx.current() || !(await ctx.memory.read()).enabled || (search.automatic && !search.query))
    return empty;
  const { items, rooms } = await collect(ctx, withOwner);
  if (!items.length || !ctx.current()) return empty;
  const matches = await ranked(ctx.memory, items, search);
  const limit = search.automatic ? 6 : 12;
  const start = search.page * limit;
  const hits: Hit[] = [];
  for (const { item, score } of matches.slice(start, start + limit)) {
    const { anchor, entry, store, revision, lead } = item;
    if (anchor && !eligible(await ctx.storage.get(rooms.get(anchor)!.id))) continue;
    const live = await store.read();
    if (!live.enabled || revision !== live.revision) continue;
    const aging = store.isAging(entry);
    hits.push({
      host: "",
      lead,
      key: entry.key,
      text: entry.text,
      updatedAt: entry.updatedAt,
      score: aging ? score * 0.7 : score,
      aging,
    });
  }
  return ctx.current() && (await ctx.memory.read()).enabled
    ? { hits, unavailable: [], more: start + limit < matches.length }
    : empty;
}

// Resolve one logical notebook across provider changes for reads, maintenance and compaction.
export async function conversationNotebook(
  home: string,
  memory: OwnerMemory,
  storage: Pick<AgentStorage, "get">,
  selection: Pick<DefaultAssistantSelection, "inspectConversationAgentIds">,
  agentId: string,
) {
  const agent = await storage.get(agentId);
  if (!agent || !eligible(agent)) return;
  const ids = await selection.inspectConversationAgentIds(agentId);
  const anchor = ids[0];
  if (!anchor || !ids.includes(agentId)) return;
  const root = anchor === agentId ? agent : await storage.get(anchor);
  const shared =
    root?.labels["neko.coordinator"] === "true" &&
    isPersonalMemoryLead(home, root) &&
    isPersonalMemoryLead(home, agent);
  return { agent, ids, shared, store: shared ? memory : memory.forConversation(anchor) };
}
