import {
  delegatedOperationScopeKey,
  validDelegatedOperationScope,
  type DelegatedOperationGrant,
  type DelegatedOperationScope,
  type IssuedDelegatedGrant,
} from "./delegated-operation-grants.js";

interface CustodyEntry {
  readonly grant: DelegatedOperationGrant;
  readonly credential: string;
}

export interface DelegatedOperationCustodyOptions<OwnerSource, AgentBinding> {
  readonly serverId: string;
  readonly verifiedOwner: (source: OwnerSource) => boolean;
  /** Reads the exact current principal established by MCP authentication, not user/model input. */
  readonly boundAgentId: (caller: AgentBinding) => string | null;
  readonly now?: () => number;
}

/** Origin daemon only. The catalog exposes no enrollment or raw credential lookup tool. */
export class DelegatedOperationCustody<OwnerSource, AgentBinding> {
  private readonly entries = new Map<string, CustodyEntry>();
  private readonly now: () => number;

  constructor(
    private readonly options: DelegatedOperationCustodyOptions<OwnerSource, AgentBinding>,
  ) {
    this.now = options.now ?? Date.now;
  }

  adopt(owner: OwnerSource, grant: DelegatedOperationGrant, credential: string): void {
    this.adoptBatch(owner, [{ grant, credential }]);
  }

  adoptBatch(owner: OwnerSource, issued: readonly IssuedDelegatedGrant[]): void {
    if (!this.options.verifiedOwner(owner)) throw Error("Current owner approval required");
    const now = this.now();
    if (!issued.length || issued.length > 4)
      throw Error("Invalid delegated operation for this origin host");
    const staged = new Map<string, CustodyEntry>();
    for (const { grant, credential } of issued) {
      if (
        !validDelegatedOperationScope(grant.scope) ||
        grant.scope.subject.originServerId !== this.options.serverId ||
        typeof credential !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(credential) ||
        !/^[a-f0-9-]{36}$/.test(grant.grantId) ||
        !Number.isSafeInteger(grant.expiresAt) ||
        grant.expiresAt <= now ||
        grant.expiresAt > now + 8 * 60 * 60 * 1000
      ) {
        throw Error("Invalid delegated operation for this origin host");
      }
      const key = delegatedOperationScopeKey(grant.scope);
      if (staged.has(key)) throw Error("Duplicate delegated operation");
      staged.set(key, {
        credential,
        grant: {
          grantId: grant.grantId,
          expiresAt: grant.expiresAt,
          scope: {
            action: grant.scope.action,
            subject: { ...grant.scope.subject },
            target: { ...grant.scope.target },
          },
        },
      });
    }
    for (const [key, item] of this.entries) {
      if (item.grant.expiresAt <= now) this.entries.delete(key);
    }
    if (new Set([...this.entries.keys(), ...staged.keys()]).size > 128)
      throw Error("Too many active delegated operations");
    // No await between validation and installation; a failed batch never replaces an old grant.
    for (const [key, item] of staged) this.entries.set(key, item);
  }

  forget(owner: OwnerSource, grantId: string): boolean {
    if (!this.options.verifiedOwner(owner)) throw Error("Current owner approval required");
    for (const [key, item] of this.entries) {
      if (item.grant.grantId === grantId) return this.entries.delete(key);
    }
    return false;
  }

  /** The callback must only be an internal, authenticated destination transport. */
  runWithCredential<T>(
    caller: AgentBinding,
    requested: Pick<DelegatedOperationScope, "target" | "action">,
    send: (credential: string, scope: DelegatedOperationScope) => Promise<T>,
  ): Promise<T> {
    const originAgentId = this.options.boundAgentId(caller);
    if (!originAgentId) return Promise.reject(Error("Authenticated requesting Lead required"));
    const scope = {
      ...requested,
      subject: { originAgentId, originServerId: this.options.serverId },
    };
    if (!validDelegatedOperationScope(scope))
      return Promise.reject(Error("Invalid exact operation"));
    const key = delegatedOperationScopeKey(scope);
    const item = this.entries.get(key);
    if (!item || item.grant.expiresAt <= this.now()) {
      if (item) this.entries.delete(key);
      return Promise.reject(Error("No current owner grant for this target and operation"));
    }
    return send(item.credential, scope);
  }
}
