import {
  AvatarPresenceInputSchema,
  type AvatarPresenceInput,
} from "@getpaseo/protocol/avatar-expression";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";

export const AVATAR_PRESENCE_TTL_MS = 15000;
interface Lease {
  owner: object;
  input: AvatarPresenceInput;
  expiresAt: number;
  validate(): Promise<boolean>;
  timer: ReturnType<typeof setTimeout>;
  controller: AbortController;
}
interface Source {
  closed: boolean;
  sequences: Map<string, number>;
  bindings: Map<string, string>;
  leases: Map<string, Lease>;
}

/** Socket-owned liveness only. No agent/client text or durable model configuration. */
export class AvatarPresenceRuntime {
  private readonly sources = new WeakMap<object, Source>();
  private readonly active = new Set<Lease>();
  private readonly observed = new Set<string>();
  constructor(
    private readonly lost: (agentId: string) => void,
    private readonly sourceLost?: (agentId: string, owner: object) => void,
  ) {}

  async update(
    owner: object,
    signal: AbortSignal,
    input: AvatarPresenceInput,
    validate: () => Promise<boolean>,
  ): Promise<number | null> {
    input = AvatarPresenceInputSchema.parse(input);
    if (signal.aborted) throw new Error("Avatar source disconnected");
    let source = this.sources.get(owner);
    if (!source) {
      source = { closed: false, sequences: new Map(), bindings: new Map(), leases: new Map() };
      this.sources.set(owner, source);
      const current = source;
      signal.addEventListener(
        "abort",
        () => {
          current.closed = true;
          for (const lease of current.leases.values()) this.remove(current, lease);
          current.sequences.clear();
          current.bindings.clear();
        },
        { once: true },
      );
    }
    if (source.closed) throw new Error("Avatar source disconnected");
    if (!source.sequences.has(input.leaseId) && source.sequences.size >= 128)
      throw new Error("Avatar source lease limit reached; reconnect this client");
    const binding = JSON.stringify([
      input.agentId,
      input.leadAgentId,
      input.workspaceId,
      input.interactionOnly === true,
    ]);
    const previousBinding = source.bindings.get(input.leaseId);
    if (previousBinding && previousBinding !== binding)
      throw new Error("Avatar lease target changed");
    source.bindings.set(input.leaseId, binding);
    const previous = source.sequences.get(input.leaseId) ?? 0;
    if (input.sequence <= previous) throw new Error("Stale avatar lease update");
    // Reserve before asynchronous scope lookup, so a later release/switch wins.
    source.sequences.set(input.leaseId, input.sequence);
    const existing = source.leases.get(input.leaseId);
    if (!input.active) {
      if (existing) this.remove(source, existing);
      return null;
    }
    if (!(await validate())) {
      if (existing) this.remove(source, existing);
      throw new Error("Avatar target does not match this lead conversation");
    }
    if (source.closed || source.sequences.get(input.leaseId) !== input.sequence)
      throw new Error("Avatar lease changed during validation");
    const lease: Lease = {
      owner,
      input,
      validate,
      expiresAt: Date.now() + AVATAR_PRESENCE_TTL_MS,
      timer: setTimeout(() => this.remove(source!, lease), AVATAR_PRESENCE_TTL_MS),
      controller: existing?.controller ?? new AbortController(),
    };
    lease.timer.unref();
    if (existing) this.remove(source, existing, false);
    source.leases.set(input.leaseId, lease);
    this.active.add(lease);
    if (!input.interactionOnly) this.observed.add(input.agentId);
    return lease.expiresAt;
  }

  hasObserved(agentId: string): boolean {
    return this.observed.has(agentId);
  }

  /** The caller obtains identity only from its own still-visible view lease. */
  interactionTarget(owner: object, leaseId: string) {
    const source = this.sources.get(owner);
    const lease = source?.leases.get(leaseId);
    if (!lease?.input.interactionOnly || lease.expiresAt <= Date.now()) return null;
    const controller = lease.controller;
    return {
      input: { ...lease.input },
      signal: controller.signal,
      validate: async () => {
        const current = source?.leases.get(leaseId);
        if (!current || controller.signal.aborted || current.expiresAt <= Date.now()) return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const valid = await Promise.race([
            current.validate(),
            new Promise<boolean>((resolve) => {
              timer = setTimeout(() => resolve(false), 1000);
            }),
          ]);
          const latest = source?.leases.get(leaseId);
          return Boolean(
            valid &&
            latest?.controller === controller &&
            !controller.signal.aborted &&
            latest.expiresAt > Date.now(),
          );
        } finally {
          clearTimeout(timer);
        }
      },
    };
  }

  /** Cached live lease only; authoritative scope is revalidated before API/apply. */
  nativeInputAllowed(agentId: string, owner: object): boolean {
    for (const lease of this.active)
      if (
        lease.owner === owner &&
        !lease.input.interactionOnly &&
        lease.input.agentId === agentId &&
        lease.input.nativeExpressions === true &&
        lease.expiresAt > Date.now()
      )
        return true;
    return false;
  }

  async visible(agentId: string, nativeExpressions = false, owner?: object): Promise<boolean> {
    const candidates = [...this.active].filter(
      (lease) =>
        lease.input.agentId === agentId &&
        !lease.input.interactionOnly &&
        lease.expiresAt > Date.now() &&
        (!owner || lease.owner === owner) &&
        (!nativeExpressions || lease.input.nativeExpressions === true),
    );
    if (!candidates.length) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Visibility must never stall a reply on a slow metadata/handoff lookup.
      return await Promise.race([
        Promise.all(
          candidates.map(async (lease) => {
            try {
              return (
                (await lease.validate()) && this.active.has(lease) && lease.expiresAt > Date.now()
              );
            } catch {
              return false;
            }
          }),
        ).then((values) => values.some(Boolean)),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 100);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private remove(source: Source, lease: Lease, notify = true): void {
    if (!this.active.delete(lease)) return;
    clearTimeout(lease.timer);
    if (notify) lease.controller.abort();
    if (source.leases.get(lease.input.leaseId) === lease) source.leases.delete(lease.input.leaseId);
    if (notify && !lease.input.interactionOnly) this.sourceLost?.(lease.input.agentId, lease.owner);
    if (
      notify &&
      !lease.input.interactionOnly &&
      ![...this.active].some(
        (other) => other.input.agentId === lease.input.agentId && !other.input.interactionOnly,
      )
    )
      this.lost(lease.input.agentId);
  }
}

interface PresenceAgent {
  id: string;
  workspaceId?: string;
  status: string;
  archivedAt?: string | null;
  labels: Record<string, string>;
}
interface Conversation {
  activeAgentId: string;
  activeWorkspaceId: string | null;
  segments: readonly { agentId: string; workspaceId: string | null }[];
}

/** Target membership and ancestry are separate: a managed child may live in another workspace. */
export async function validateAvatarPresenceTarget(
  input: AvatarPresenceInput,
  serverId: string,
  getAgent: (id: string) => Promise<PresenceAgent | null>,
  getConversation: (id: string) => Promise<Conversation | null>,
): Promise<boolean> {
  const target = await getAgent(input.agentId);
  if (
    !target ||
    target.workspaceId !== input.workspaceId ||
    target.archivedAt ||
    (target.status === "closed" && !input.interactionOnly)
  )
    return false;
  const root = await findPresenceRoot(target, serverId, getAgent);
  if (!root) return false;
  const conversation = await getConversation(root.id);
  if (!conversation)
    return root.labels["paseo.role"] !== "assistant" && root.id === input.leadAgentId;
  const first = conversation.segments[0];
  const member = conversation.segments.find((segment) => segment.agentId === root.id);
  if (
    !first ||
    first.agentId !== input.leadAgentId ||
    !member ||
    member.workspaceId !== root.workspaceId ||
    new Set(conversation.segments.map((segment) => segment.agentId)).size !==
      conversation.segments.length
  )
    return false;
  const anchor = await getAgent(first.agentId);
  if (!anchor || anchor.workspaceId !== first.workspaceId) return false;
  return (
    target.id !== root.id ||
    (conversation.activeAgentId === target.id &&
      conversation.activeWorkspaceId === target.workspaceId)
  );
}

async function findPresenceRoot(
  target: PresenceAgent,
  serverId: string,
  getAgent: (id: string) => Promise<PresenceAgent | null>,
): Promise<PresenceAgent | null> {
  let root = target;
  const visited = new Set<string>();
  while (true) {
    if (visited.has(root.id) || visited.size >= 64) return null;
    visited.add(root.id);
    const parent = getParentAddressFromLabels(root.labels, serverId);
    if (!parent) break;
    if (parent.serverId !== serverId) return null;
    const next = await getAgent(parent.agentId);
    if (!next) return null;
    root = next;
  }
  return root;
}
